import { logger } from '../config/logger.js';
import { orderRepository } from '../repositories/order.repository.js';
import { stripeService } from './stripe.service.js';
import { orderService } from './order.service.js';
import { inventoryService } from './inventory/inventory.service.js';
import { inventoryReconciliationService } from './inventory-reconciliation.service.js';
import { InventoryReservationStatus } from '../types/inventory.types.js';
import { OrderStatus } from '../constants/order-status.js';
import { isDatabaseConnected } from '../config/database.js';

export interface ReconciliationResultItem {
  orderId: string;
  orderNumber: string;
  previousStatus: OrderStatus;
  newStatus: OrderStatus;
  action: 'recovered_paid' | 'marked_expired' | 'verified_failed' | 'skipped' | 'reservation_released' | 'uncertain_skipped';
  reason: string;
}

export interface ReconciliationSummary {
  timestamp: string;
  processedCount: number;
  recoveredCount: number;
  expiredCount: number;
  failedCount: number;
  skippedCount: number;
  details: ReconciliationResultItem[];
}

export class PaymentSchedulerService {
  private timer: NodeJS.Timeout | null = null;
  private isRunning: boolean = false;
  private intervalMs: number;

  constructor(intervalMs: number = 10 * 60 * 1000) {
    // Default interval: 10 minutes
    this.intervalMs = intervalMs;
  }

  /**
   * Start periodic background reconciliation schedule
   */
  start(): void {
    if (this.timer) {
      logger.warn('Payment scheduler is already active. Ignoring start request.');
      return;
    }

    logger.info(
      { intervalMinutes: Math.round(this.intervalMs / 60000) },
      'Payment Recovery & Reconciliation Scheduler initialized'
    );

    this.timer = setInterval(async () => {
      try {
        await this.runReconciliation();
      } catch (err) {
        logger.error({ err }, 'Error during scheduled payment reconciliation cycle');
      }
    }, this.intervalMs);

    // unref prevents the background timer from blocking process exit during tests/shutdown
    if (this.timer.unref) {
      this.timer.unref();
    }
  }

  /**
   * Gracefully stop the periodic background schedule
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      logger.info('Payment Recovery & Reconciliation Scheduler stopped cleanly');
    }
  }

 
  async runReconciliation(force: boolean = false): Promise<ReconciliationSummary> {
    if (this.isRunning) {
      logger.warn('A reconciliation cycle is already in progress. Skipping duplicate tick.');
      return {
        timestamp: new Date().toISOString(),
        processedCount: 0,
        recoveredCount: 0,
        expiredCount: 0,
        failedCount: 0,
        skippedCount: 0,
        details: [],
      };
    }

    if (!isDatabaseConnected() && !force) {
      logger.info('Database not connected; skipping scheduled payment reconciliation cycle');
      return {
        timestamp: new Date().toISOString(),
        processedCount: 0,
        recoveredCount: 0,
        expiredCount: 0,
        failedCount: 0,
        skippedCount: 0,
        details: [],
      };
    }

    this.isRunning = true;
    const details: ReconciliationResultItem[] = [];
    let recoveredCount = 0;
    let expiredCount = 0;
    let failedCount = 0;
    let skippedCount = 0;

    logger.info('🔍 Starting automated payment reconciliation cycle...');

    try {
      // -------------------------------------------------------------
      // 1. RECONCILE STALE & EXPIRED PENDING ORDERS
      // -------------------------------------------------------------
      const cutoffDate = force ? new Date() : new Date(Date.now() - 30 * 60 * 1000);
      const stalePendingOrders = await orderRepository.findStalePendingOrders(cutoffDate, 50);

      for (const order of stalePendingOrders) {
        const paymentIntentId = order.payment?.stripePaymentIntentId || order.payment?.stripeSessionId;

        if (paymentIntentId) {
          try {
            const pi = await stripeService.getPaymentIntent(paymentIntentId);

            // Subcase 1a: Customer actually paid in Stripe, but webhook was dropped/delayed
            if (pi.status === 'succeeded') {
              await orderService.handlePaymentSuccess({
                orderId: order.id,
                stripePaymentIntentId: pi.id,
                stripeCustomerId:
                  typeof pi.customer === 'string'
                    ? pi.customer
                    : pi.customer?.id,
              });

              recoveredCount++;
              details.push({
                orderId: order.id,
                orderNumber: order.orderNumber,
                previousStatus: OrderStatus.PENDING,
                newStatus: OrderStatus.PAID,
                action: 'recovered_paid',
                reason: 'Stripe PaymentIntent succeeded. Recovered dropped webhook state.',
              });
              logger.info({ orderNumber: order.orderNumber }, '✅ Schedule recovered paid pending order');
              continue;
            }

            // Subcase 1b: Stripe payment still processing / requires action
            if (pi.status === 'processing' || pi.status === 'requires_action') {
              logger.info(
                { orderId: order.id, piStatus: pi.status },
                '🕒 Payment is still processing/requires action. Keeping inventory reservation intact.'
              );
              skippedCount++;
              details.push({
                orderId: order.id,
                orderNumber: order.orderNumber,
                previousStatus: OrderStatus.PENDING,
                newStatus: OrderStatus.PENDING,
                action: 'uncertain_skipped',
                reason: `PaymentIntent is in '${pi.status}'. Preserved reservation.`,
              });
              continue;
            }

            // Subcase 1c: PaymentIntent expired or requires payment method and order TTL exceeded
            if (pi.status === 'requires_payment_method' || pi.status === 'canceled') {
              if (order.expiresAt && new Date(order.expiresAt).getTime() <= Date.now()) {
                await stripeService.cancelPaymentIntent(paymentIntentId).catch(() => {});
                await inventoryService.releaseReservation(order.id, 'RECONCILIATION_ORDER_EXPIRED');

                await orderRepository.updateStatus(order.id, OrderStatus.EXPIRED, {
                  paymentStatus: 'unpaid',
                });

                expiredCount++;
                details.push({
                  orderId: order.id,
                  orderNumber: order.orderNumber,
                  previousStatus: OrderStatus.PENDING,
                  newStatus: OrderStatus.EXPIRED,
                  action: 'marked_expired',
                  reason: 'Stripe PaymentIntent expired without payment. Released reservation and marked order EXPIRED.',
                });
                logger.info({ orderNumber: order.orderNumber }, '🕒 Schedule released reservation and marked expired pending order');
                continue;
              }
            }
          } catch (err) {
            logger.warn({ err, orderId: order.id }, 'Non-blocking error checking payment intent in schedule');
          }
        } else if (order.expiresAt && new Date(order.expiresAt).getTime() <= Date.now()) {
          // No session attached and order TTL passed
          if (order.payment?.stripePaymentIntentId) {
            await stripeService.cancelPaymentIntent(order.payment.stripePaymentIntentId).catch(() => {});
          }
          await inventoryService.releaseReservation(order.id, 'RECONCILIATION_NO_SESSION_EXPIRED');
          await orderRepository.updateStatus(order.id, OrderStatus.EXPIRED);
          expiredCount++;
          details.push({
            orderId: order.id,
            orderNumber: order.orderNumber,
            previousStatus: OrderStatus.PENDING,
            newStatus: OrderStatus.EXPIRED,
            action: 'marked_expired',
            reason: 'Order checkout expired without active Stripe session. Released reservation.',
          });
          continue;
        }

        skippedCount++;
      }

      // -------------------------------------------------------------
      // 2. RECONCILE RECENT FAILED PAYMENT ORDERS (PREVIOUS FAILURES)
      // -------------------------------------------------------------
      const sinceDate = new Date(Date.now() - 24 * 60 * 60 * 1000); // Last 24 hours
      const recentFailedOrders = await orderRepository.findFailedOrdersForReconciliation(sinceDate, 50);

      for (const order of recentFailedOrders) {
        const paymentIntentId = order.payment?.stripePaymentIntentId;

        if (paymentIntentId) {
          try {
            const pi = await stripeService.getPaymentIntent(paymentIntentId);

            // Subcase 2a: PaymentIntent was retried and actually succeeded
            if (pi && pi.status === 'succeeded') {
              await orderService.handlePaymentSuccess({
                orderId: order.id,
                stripePaymentIntentId: pi.id,
                stripeCustomerId: typeof pi.customer === 'string' ? pi.customer : pi.customer?.id,
              });

              recoveredCount++;
              details.push({
                orderId: order.id,
                orderNumber: order.orderNumber,
                previousStatus: OrderStatus.PAYMENT_FAILED,
                newStatus: OrderStatus.PAID,
                action: 'recovered_paid',
                reason: 'PaymentIntent succeeded on subsequent customer retry. Recovered order to PAID.',
              });
              logger.info({ orderNumber: order.orderNumber }, '🎉 Schedule recovered previously failed order to PAID');
              continue;
            }

            // Subcase 2b: Payment remains failed; update metadata reconciliation audit
            if (pi && pi.status === 'canceled') {
              await inventoryService.releaseReservation(order.id, 'RECONCILIATION_PAYMENT_CANCELED').catch(() => {});
            }

            const prevAttempts = (order.metadata as any)?.reconciliationAttempts
              ? Number((order.metadata as any).reconciliationAttempts)
              : 0;

            await orderRepository.updateOrder(order.id, {
              metadata: {
                ...order.metadata,
                lastReconciledAt: new Date().toISOString(),
                reconciliationAttempts: String(prevAttempts + 1),
                latestPaymentIntentStatus: pi.status,
              },
            });

            failedCount++;
            details.push({
              orderId: order.id,
              orderNumber: order.orderNumber,
              previousStatus: OrderStatus.PAYMENT_FAILED,
              newStatus: OrderStatus.PAYMENT_FAILED,
              action: 'verified_failed',
              reason: `PaymentIntent confirmed failed with status '${pi.status}'. Reconciled audit timestamp.`,
            });
          } catch (piErr) {
            logger.warn({ piErr, orderId: order.id }, 'Could not check PaymentIntent in failed payment schedule');
            skippedCount++;
          }
        } else {
          skippedCount++;
        }
      }

      // -------------------------------------------------------------
      // 3. RECONCILE STALE & ORPHANED INVENTORY RESERVATIONS
      // -------------------------------------------------------------
      const staleReservations = await inventoryService.findStaleReservations(cutoffDate, InventoryReservationStatus.RESERVED, 50);

      for (const res of staleReservations) {
        try {
          const resOrder = await orderRepository.findById(res.orderId);

          if (resOrder && resOrder.status === OrderStatus.PAID) {
            // Associated order was already paid, commit the reservation
            await inventoryService.commitReservation(res.orderId, {
              paymentIntentId: res.paymentIntentId || resOrder.payment?.stripePaymentIntentId,
            });
            continue;
          }

          if (res.paymentIntentId) {
            const pi = await stripeService.getPaymentIntent(res.paymentIntentId);

            if (pi.status === 'succeeded') {
              // Scenario A: Stripe succeeded, recover payment & commit
              await orderService.handlePaymentSuccess({
                orderId: res.orderId,
                stripePaymentIntentId: pi.id,
                stripeCustomerId: typeof pi.customer === 'string' ? pi.customer : pi.customer?.id,
              });
              recoveredCount++;
              continue;
            }

            if (pi.status === 'processing' || pi.status === 'requires_action') {
              // Scenario C: Do not release yet
              logger.info(
                { orderId: res.orderId, piStatus: pi.status },
                '🕒 Scenario C: Stale reservation PaymentIntent is processing/requires_action. Preserving reservation.'
              );
              skippedCount++;
              continue;
            }

            // Scenario B: Payment cancelled or failed; cancel cancellable PaymentIntent before releasing
            await stripeService.cancelPaymentIntent(res.paymentIntentId).catch(() => {});
            await inventoryService.releaseReservation(res.orderId, `RECONCILIATION_STALE_PI_${pi.status.toUpperCase()}`);

            if (resOrder && resOrder.status === OrderStatus.PENDING) {
              await orderRepository.updateStatus(res.orderId, OrderStatus.EXPIRED);
            }

            expiredCount++;
            details.push({
              orderId: res.orderId,
              orderNumber: resOrder?.orderNumber || res.orderId,
              previousStatus: resOrder?.status || OrderStatus.PENDING,
              newStatus: OrderStatus.EXPIRED,
              action: 'reservation_released',
              reason: `Stale reservation released after verifying Stripe status '${pi.status}'.`,
            });
          } else if (new Date(res.expiresAt).getTime() <= Date.now()) {
            // No PaymentIntent attached and reservation TTL expired
            await inventoryService.releaseReservation(res.orderId, 'RECONCILIATION_EXPIRED_NO_PAYMENT');

            if (resOrder && resOrder.status === OrderStatus.PENDING) {
              await orderRepository.updateStatus(res.orderId, OrderStatus.EXPIRED);
            }

            expiredCount++;
            details.push({
              orderId: res.orderId,
              orderNumber: resOrder?.orderNumber || res.orderId,
              previousStatus: resOrder?.status || OrderStatus.PENDING,
              newStatus: OrderStatus.EXPIRED,
              action: 'reservation_released',
              reason: 'Stale reservation expired without attached PaymentIntent.',
            });
          }
        } catch (resErr) {
          logger.warn({ resErr, orderId: res.orderId }, 'Non-blocking error reconciling stale inventory reservation');
          skippedCount++;
        }
      }
    } finally {
      this.isRunning = false;
    }

    const summary: ReconciliationSummary = {
      timestamp: new Date().toISOString(),
      processedCount: details.length,
      recoveredCount,
      expiredCount,
      failedCount,
      skippedCount,
      details,
    };

    logger.info(
      {
        processed: summary.processedCount,
        recovered: summary.recoveredCount,
        expired: summary.expiredCount,
        failed: summary.failedCount,
      },
      '🏁 Scheduled payment reconciliation cycle finished'
    );

    return summary;
  }
}

export const paymentScheduler = new PaymentSchedulerService();
