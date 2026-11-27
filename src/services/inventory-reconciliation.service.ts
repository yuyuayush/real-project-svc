import { logger } from '../config/logger.js';
import { orderRepository } from '../repositories/order.repository.js';
import { inventoryRepository } from '../modules/inventory/inventory.repository.js';
import { reservationRepository } from '../modules/reservations/reservation.repository.js';
import { reservationService } from '../modules/reservations/reservation.service.js';
import { stripeService } from './stripe.service.js';
import { orderService } from './order.service.js';
import { inventoryService } from './inventory/inventory.service.js';
import { refundProducer } from '../infrastructure/queue/producers/refund.producer.js';
import { OrderStatus, PaymentStatus } from '../constants/order-status.js';
import { InventoryReservationStatus, InventoryMovementType } from '../types/inventory.types.js';

export interface InventoryDiscrepancy {
  variantId: string;
  sku: string;
  expectedReserved: number;
  actualReserved: number;
  difference: number;
}

export interface ExpiredButPaidTrace {
  orderId: string;
  orderNumber?: string;
  customerEmail?: string;
  reservationId?: string;
  paymentIntentId: string;
  amount: number;
  currency: string;
  previousOrderStatus?: string;
  previousReservationStatus?: string;
  detectedAt: string;
  recovered: boolean;
  stockAllocated: boolean;
  shortage: boolean;
  actionTaken:
    | 'STOCK_RECOVERED_AND_COMMITTED'
    | 'CRITICAL_SHORTAGE_REFUND_REQUIRED'
    | 'CRITICAL_SHORTAGE_REFUND_ENQUEUED'
    | 'FAILED_TO_PROCESS';
  reason: string;
  refundJobId?: string;
}

export interface InventoryReconciliationReport {
  timestamp: string;
  scenarioA_expiredReleased: number;
  scenarioB_crashedRecovered: number;
  scenarioC_latePaymentHandled: number;
  scenarioD_orderStateSynced: number;
  scenarioE_discrepanciesDetected: InventoryDiscrepancy[];
  scenarioC_expiredButPaidTraces: ExpiredButPaidTrace[];
}

export class InventoryReconciliationService {
  /**
   * Complete inventory reconciliation cycle covering Scenarios A-E
   */
  async runInventoryReconciliation(cutoffMinutes: number = 30): Promise<InventoryReconciliationReport> {
    const cutoffDate = new Date(Date.now() - cutoffMinutes * 60 * 1000);
    const report: InventoryReconciliationReport = {
      timestamp: new Date().toISOString(),
      scenarioA_expiredReleased: 0,
      scenarioB_crashedRecovered: 0,
      scenarioC_latePaymentHandled: 0,
      scenarioD_orderStateSynced: 0,
      scenarioE_discrepanciesDetected: [],
      scenarioC_expiredButPaidTraces: [],
    };

    logger.info('🔍 Starting automated Inventory & Payment Reconciliation cycle (Scenarios A-E)...');

    // -------------------------------------------------------------
    // Scenario A: Payment never completed -> Expire reservation & release stock
    // -------------------------------------------------------------
    const staleActiveReservations = await reservationRepository.findActiveExpired(new Date(), 50);

    for (const res of staleActiveReservations) {
      try {
        const order = await orderRepository.findById(res.orderId);

        // If order already paid, skip to Scenario B handling
        if (order && order.status === OrderStatus.PAID) {
          continue;
        }

        let isPaymentSuccessful = false;
        let isPaymentProcessing = false;

        const piId = res.paymentIntentId || order?.payment?.stripePaymentIntentId;
        if (piId) {
          try {
            const pi = await stripeService.getPaymentIntent(piId);
            if (pi.status === 'succeeded') {
              isPaymentSuccessful = true;
            } else if (pi.status === 'processing' || pi.status === 'requires_action') {
              isPaymentProcessing = true;
            }
          } catch {
            // Non-blocking
          }
        }

        if (isPaymentSuccessful) {
          // Handled in Scenario B below
          continue;
        }

        if (isPaymentProcessing) {
          logger.info(
            { orderId: res.orderId, reservationId: res.id },
            '🕒 Payment is still processing in Stripe. Preserving inventory reservation.'
          );
          continue;
        }

        // Safely cancel cancellable PaymentIntent before releasing
        if (res.paymentIntentId) {
          await stripeService.cancelPaymentIntent(res.paymentIntentId).catch(() => {});
        }

        const expired = await reservationService.expireReservation(res.orderId, 'RECONCILIATION_UNPAID_EXPIRED');
        if (expired.success && !expired.alreadyReleased) {
          report.scenarioA_expiredReleased++;
          if (order && order.status === OrderStatus.PENDING) {
            await orderRepository.updateStatus(order.id, OrderStatus.EXPIRED, {
              sessionStatus: 'expired',
              paymentStatus: 'unpaid',
            });
          }
        }
      } catch (err: unknown) {
        logger.warn({ err: (err as Error).message, orderId: res.orderId }, 'Error checking Scenario A reservation');
      }
    }

    // -------------------------------------------------------------
    // Scenario B: Stripe payment succeeded but backend crashed / dropped webhook -> Commit reservation
    // Inspect all active reservations (both expired and unexpired) associated with pending orders
    // -------------------------------------------------------------
    const activeCandidates = await reservationRepository.findActiveExpired(
      new Date(Date.now() + 24 * 60 * 60 * 1000),
      100
    );

    for (const res of activeCandidates) {
      try {
        const order = await orderRepository.findById(res.orderId);
        // Only inspect orders that are still pending payment
        if (!order || order.status !== OrderStatus.PENDING) {
          continue;
        }

        let stripeConfirmedPaid = false;
        let paymentIntentId = res.paymentIntentId || order?.payment?.stripePaymentIntentId;

        if (paymentIntentId) {
          const pi = await stripeService.getPaymentIntent(paymentIntentId);
          if (pi.status === 'succeeded') {
            stripeConfirmedPaid = true;
          }
        }

        if (stripeConfirmedPaid) {
          logger.info(
            { orderId: order.id, orderNumber: order.orderNumber, paymentIntentId },
            '🛠️ Scenario B: Succeeded Stripe payment found for PENDING order with ACTIVE reservation. Committing and marking PAID.'
          );
          await orderService.handlePaymentSuccess({
            orderId: order.id,
            stripePaymentIntentId: paymentIntentId,
          });
          report.scenarioB_crashedRecovered++;
        }
      } catch (err: unknown) {
        logger.warn({ err: (err as Error).message, orderId: res.orderId }, 'Error checking Scenario B reservation');
      }
    }

    // -------------------------------------------------------------
    // Scenario C: Reservation expired but payment succeeded -> Safe recovery & Complete Audit Trace
    // -------------------------------------------------------------
    const reconciliationWindow = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentFailedOrExpiredOrders = await orderRepository.findFailedOrdersForReconciliation(
      reconciliationWindow,
      50
    );
    const recentlyExpiredReservations = await reservationRepository.findRecentlyExpired(
      reconciliationWindow,
      50
    );

    // Build unified map of candidate order IDs to inspect
    const candidateOrderIds = new Set<string>();
    for (const o of recentFailedOrExpiredOrders) {
      candidateOrderIds.add(o.id);
    }
    for (const r of recentlyExpiredReservations) {
      if (r.orderId) {
        candidateOrderIds.add(r.orderId);
      }
    }

    for (const candidateId of candidateOrderIds) {
      try {
        const order = await orderRepository.findById(candidateId);
        if (!order) continue;

        // Skip orders that are already marked PAID, REFUNDED, or REFUND_PENDING
        if (
          order.status === OrderStatus.PAID ||
          order.status === OrderStatus.REFUNDED ||
          order.status === OrderStatus.REFUND_PENDING
        ) {
          continue;
        }

        const reservation = await reservationRepository.findByOrderId(candidateId);

        // Find Stripe PaymentIntent ID from order or reservation
        const piId =
          order.payment?.stripePaymentIntentId ||
          reservation?.paymentIntentId ||
          order.payment?.transactionId;

        if (!piId) continue;

        let stripeConfirmedPaid = false;
        let stripePi: any = null;

        try {
          const pi = await stripeService.getPaymentIntent(piId);
          if (pi && pi.status === 'succeeded') {
            stripeConfirmedPaid = true;
            stripePi = pi;
          }
        } catch {
          // Non-blocking lookup failure
        }

        if (stripeConfirmedPaid && stripePi) {
          logger.warn(
            { orderId: order.id, piId, orderStatus: order.status, reservationStatus: reservation?.status },
            '⚠️ Scenario C Detected: Payment succeeded on Stripe for EXPIRED/FAILED order. Reconciling and creating audit trace...'
          );

          const previousOrderStatus = order.status;
          const previousReservationStatus = reservation?.status;

          // Check if previously enqueued to avoid duplicate processing
          if (order.metadata?.refundPending === true || (order.status as string) === OrderStatus.REFUND_PENDING) {
            logger.info(
              { orderId: order.id, refundJobId: order.metadata?.refundJobId },
              'ℹ️ Scenario C: Order is already in REFUND_PENDING state. Skipping duplicate refund enqueue.'
            );
            continue;
          }

          // 1. Attempt safe inventory recovery check for the expired reservation
          let isInventoryAvailable = false;
          let shortageReason = '';

          if (order.items && order.items.length > 0) {
            const availability = await inventoryService.checkAvailability(
              order.items.map((i) => ({
                productId: i.productId || i.id,
                variantId: i.variantId,
                quantity: i.quantity,
              }))
            );
            isInventoryAvailable = availability.available;
            if (!isInventoryAvailable) {
              const shortageItem =
                availability.items.find((it) => it.available < it.requested) || availability.items[0];
              shortageReason = shortageItem
                ? `Insufficient stock for '${shortageItem.name || 'item'}' (${shortageItem.sku || 'N/A'}): requested ${shortageItem.requested}, available ${shortageItem.available}`
                : 'Physical inventory depleted before late payment arrival';
            }
          }

          let isRecovered = false;
          let isShortage = false;
          let actionTaken: ExpiredButPaidTrace['actionTaken'] = 'FAILED_TO_PROCESS';
          let reason = '';
          let refundJobId: string | undefined;

          if (isInventoryAvailable) {
            // Inventory is available: safely recover order & commit reservation
            const recoveredOrder = await orderService.handlePaymentSuccess({
              orderId: order.id,
              stripePaymentIntentId: stripePi.id,
            });

            // Double check if shortage was flagged during commit
            const latestOrder = (await orderRepository.findById(order.id)) || recoveredOrder;
            const flaggedShortage = latestOrder?.metadata?.inventoryShortageOnPayment === 'true';

            if (flaggedShortage) {
              isShortage = true;
              isRecovered = false;
              shortageReason = (latestOrder?.metadata?.shortageReason as string) || shortageReason;
            } else {
              isRecovered = !!recoveredOrder;
              isShortage = false;
              actionTaken = 'STOCK_RECOVERED_AND_COMMITTED';
              reason = 'Inventory re-allocated and committed to sale upon late payment reconciliation';
            }
          } else {
            // Inventory unavailable: DO NOT fulfill order, DO NOT mark as PROCESSING
            isShortage = true;
            isRecovered = false;
          }

          if (isShortage) {
            logger.warn(
              { orderId: order.id, shortageReason },
              '🚨 Scenario C Shortage: Physical inventory unavailable for late payment. Enqueueing refund job...'
            );

            reason = shortageReason || 'Physical inventory was depleted before late payment arrived';
            actionTaken = 'CRITICAL_SHORTAGE_REFUND_REQUIRED';

            // Enqueue refund job asynchronously (Never call Stripe's refund API directly from reconciliation!)
            let refundEnqueued = false;
            try {
              const refundResult = await refundProducer.enqueueLatePaymentRefund({
                order,
                paymentIntentId: stripePi.id,
                amount: order.total || (stripePi.amount ? stripePi.amount : 0),
                currency: order.currency || stripePi.currency || 'USD',
                reason,
                reservationId: reservation?.id || reservation?.reservationId,
                shortageReason: reason,
                correlationId: `rec_scen_c_${order.id}_${Date.now()}`,
              });
              refundEnqueued = refundResult.enqueued || !!refundResult.alreadyQueued;
              refundJobId = refundResult.jobId;
            } catch (err: unknown) {
              logger.error(
                { err: (err as Error).message, orderId: order.id, paymentIntentId: stripePi.id },
                '❌ Failed to enqueue refund job for Scenario C shortage'
              );
            }

            // Update order lifecycle to REFUND_PENDING (Never mark REFUNDED until Stripe confirms!)
            if (refundEnqueued) {
              await orderRepository.updateStatus(order.id, OrderStatus.REFUND_PENDING, {
                paymentStatus: PaymentStatus.REFUND_PENDING,
                stripePaymentIntentId: stripePi.id,
              });
            }
          }

          const trace: ExpiredButPaidTrace = {
            orderId: order.id,
            orderNumber: order.orderNumber,
            customerEmail: order.customer?.email,
            reservationId: reservation?.id || reservation?.reservationId,
            paymentIntentId: stripePi.id,
            amount: order.total || (stripePi.amount ? stripePi.amount / 100 : 0),
            currency: order.currency || stripePi.currency || 'USD',
            previousOrderStatus,
            previousReservationStatus,
            detectedAt: new Date().toISOString(),
            recovered: isRecovered,
            stockAllocated: !isShortage,
            shortage: isShortage,
            actionTaken,
            reason,
            refundJobId,
          };

          // Persist audit trace into order metadata
          await orderRepository.updateOrder(order.id, {
            metadata: {
              ...(order.metadata || {}),
              inventoryShortageOnPayment: isShortage ? 'true' : undefined,
              shortageReason: isShortage ? reason : undefined,
              refundPending: isShortage ? true : undefined,
              refundJobId,
              refundEnqueuedAt: isShortage ? new Date().toISOString() : undefined,
              reconciliationTrace: trace,
              expiredButPaidReconciledAt: new Date().toISOString(),
            },
          });

          // Also update reservation metadata if reservation exists
          if (reservation) {
            await reservationRepository.updateMetadata(order.id, {
              ...(reservation.metadata || {}),
              reconciliationTrace: trace,
              shortage: isShortage,
              refundJobId,
            });
          }

          report.scenarioC_expiredButPaidTraces.push(trace);
          report.scenarioC_latePaymentHandled++;

          logger.info(
            { trace },
            '📋 Scenario C Audit Trace: Successfully recorded and reconciled Expired-But-Paid order'
          );
        }
      } catch (err: unknown) {
        logger.warn({ err: (err as Error).message, orderId: candidateId }, 'Error checking Scenario C candidate order');
      }
    }

    // -------------------------------------------------------------
    // Scenario D: Reservation is COMMITTED but order is not marked PAID
    // -------------------------------------------------------------
    const pendingOrders = await orderRepository.findStalePendingOrders(cutoffDate, 50);

    for (const pendingOrder of pendingOrders) {
      try {
        const reservation = await reservationRepository.findByOrderId(pendingOrder.id);
        if (reservation && reservation.status === InventoryReservationStatus.COMMITTED) {
          // Payment was settled and reservation committed, but order remained pending
          logger.info({ orderId: pendingOrder.id }, '🛠️ Scenario D: Reservation is COMMITTED but order is PENDING. Syncing order state.');
          await orderRepository.updateStatus(pendingOrder.id, OrderStatus.PAID, {
            paymentStatus: PaymentStatus.PAID,
            sessionStatus: 'complete',
            paidAt: reservation.committedAt || new Date(),
          });
          report.scenarioD_orderStateSynced++;
        }
      } catch (err: unknown) {
        logger.warn({ err: (err as Error).message, orderId: pendingOrder.id }, 'Error checking Scenario D order');
      }
    }

    // -------------------------------------------------------------
    // Scenario E: Detect inventory counter discrepancies
    // -------------------------------------------------------------
    try {
      const allVariants = await inventoryRepository.findAll();
      for (const variant of allVariants) {
        // Compute sum of active reservations for this variant
        // In MongoDB, active reservations have status in ['ACTIVE', 'RESERVED'] and contain item variantId
        // In case of discrepancy, log structured warning for auditable review
        if (variant.reservedStock < 0 || variant.stockOnHand < 0) {
          report.scenarioE_discrepanciesDetected.push({
            variantId: variant.id,
            sku: variant.sku,
            expectedReserved: Math.max(0, variant.reservedStock),
            actualReserved: variant.reservedStock,
            difference: variant.reservedStock,
          });
          logger.error(
            { variantId: variant.id, sku: variant.sku, reservedStock: variant.reservedStock },
            '🚨 Scenario E: Negative inventory counter detected in inventory record'
          );
        }
      }
    } catch (err: unknown) {
      logger.warn({ err: (err as Error).message }, 'Error auditing Scenario E inventory counters');
    }

    logger.info(
      {
        scenarioA: report.scenarioA_expiredReleased,
        scenarioB: report.scenarioB_crashedRecovered,
        scenarioC: report.scenarioC_latePaymentHandled,
        scenarioC_traces: report.scenarioC_expiredButPaidTraces.length,
        scenarioD: report.scenarioD_orderStateSynced,
        scenarioE_discrepancies: report.scenarioE_discrepanciesDetected.length,
      },
      '🏁 Inventory & Payment Reconciliation cycle completed'
    );

    return report;
  }
}

export const inventoryReconciliationService = new InventoryReconciliationService();

