import { Request, Response } from 'express';
import { z } from 'zod';
import { orderService } from './order.service.js';
import { stripeService } from '../payment/stripe.service.js';
import { asyncHandler } from '../../shared/utils/async-handler.js';
import { validateSchema } from '../../utils/validator.js';
import { type CreateCheckoutInput } from '../../types/index.js';
import { cartRepository } from '../cart/cart.repository.js';
import { BadRequestError } from '../../shared/errors/index.js';
import { ApiResponse } from '../../shared/responses/api-response.js';

export type { CreateCheckoutInput };

export const createCheckoutSchema = z.object({
  orderId: z.string().optional(),
  customer: z.object({
    customerId: z.string().optional(),
    stripeCustomerId: z.string().optional(),
    name: z.string().min(2, 'Name is required'),
    email: z.string().email('Valid email is required'),
    phone: z.string().optional(),
    address: z
      .object({
        line1: z.string().min(3),
        line2: z.string().optional(),
        city: z.string().min(2),
        state: z.string().optional(),
        postalCode: z.string().min(2),
        country: z.string().min(2),
      })
      .optional(),
  }),
  items: z
    .array(
      z.object({
        id: z.string().optional(),
        variantId: z.string().optional(),
        name: z.string().min(1, 'Item name is required'),
        description: z.string().optional(),
        price: z.number().int().positive('Price in cents must be positive'),
        quantity: z.number().int().positive('Quantity must be >= 1'),
        imageUrl: z.string().url().optional(),
      })
    )
    .optional(),
  currency: z.string().length(3).optional(),
  shippingFee: z.number().int().nonnegative().optional(),
  shippingMethod: z.string().optional(),
  taxRate: z.number().min(0).max(1).optional(),
  discount: z.number().int().nonnegative().optional(),
  couponCode: z.string().optional(),
  successUrl: z.string().url().optional(),
  cancelUrl: z.string().url().optional(),
  metadata: z.record(z.string()).optional(),
  idempotencyKey: z.string().optional(),
  IdempotentKey: z.string().optional(),
});

/**
 * Resolves checkout items from request payload or customer's active MongoDB cart
 */
async function resolveCheckoutItems(
  providedItems?: CreateCheckoutInput['items'],
  customerId?: string
) {
  if (providedItems && providedItems.length > 0) {
    return providedItems;
  }

  if (customerId) {
    const cart = await cartRepository.findByUserId(customerId);
    if (cart && cart.items && cart.items.length > 0) {
      return cart.items
        .filter((item) => item.selected !== false)
        .map((item) => ({
          id: item.productId,
          variantId: (item as any).variantId || undefined,
          name: item.product?.name || 'Product',
          description: item.product?.description,
          price: Math.round(item.product?.price || 0),
          quantity: Math.max(1, item.quantity),
          imageUrl: item.product?.imageUrl,
        }));
    }
  }

  throw new BadRequestError('An order must have at least one item');
}

/**
 * Controller orchestrating checkout flows: Stripe Checkout Sessions,
 * Payment Element sessions, payment verification, and failure recording.
 */
export class CheckoutController {
  static createSession = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const data = validateSchema(createCheckoutSchema, req.body);
    const customerId = (req as any).user?.id || data.customer.customerId;
    const items = await resolveCheckoutItems(data.items, customerId);

    const result = await orderService.createCheckoutOrder(
      {
        orderId: data.orderId,
        customer: {
          ...data.customer,
          ...(customerId ? { customerId } : {}),
        },
        items,
        currency: data.currency,
        shippingFee: data.shippingFee,
        shippingMethod: data.shippingMethod,
        taxRate: data.taxRate,
        discount: data.discount,
        couponCode: data.couponCode,
        metadata: data.metadata,
        idempotencyKey: data.idempotencyKey || data.IdempotentKey,
      },
      data.successUrl,
      data.cancelUrl
    );

    if (result.type === 'checkout_in_progress') {
      res.status(409).json({
        success: false,
        error: {
          code: 'CHECKOUT_IN_PROGRESS',
          message:
            result.message ||
            'A checkout session is currently being created for this cart. Please retry in a moment.',
        },
      });
      return;
    }

    const statusCode = result.type === 'already_paid' ? 200 : result.type === 'reused' ? 200 : 201;

    res.status(statusCode).json({
      success: true,
      data: {
        type: result.type,
        orderId: result.order.id,
        orderNumber: result.order.orderNumber,
        total: result.order.total,
        currency: result.order.currency,
        clientSecret: result.clientSecret,
        sessionId: result.sessionId || result.paymentIntentId,
        checkoutUrl: result.checkoutUrl,
        paymentIntentId: result.paymentIntentId || result.order.payment?.stripePaymentIntentId,
        cartFingerprint: result.order.cartFingerprint,
        attempt: result.order.attempt || {
          count: result.order.checkoutAttempt || result.order.payment?.attempt || 1,
          reason: 'INITIAL_CHECKOUT',
          lastAttemptAt: new Date(),
        },
        checkoutAttempt: result.order.attempt?.count || result.order.checkoutAttempt || result.order.payment?.attempt || 1,
        isAlreadyPaid: result.type === 'already_paid',
      },
    });
  });

  /**
   * Create Checkout Session with ui_mode: 'elements' for Payment Element in-page checkout
   */
  static createPaymentIntentOrder = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const data = validateSchema(createCheckoutSchema, req.body);
    const customerId = (req as any).user?.id || data.customer.customerId;
    const items = await resolveCheckoutItems(data.items, customerId);

    const result = await orderService.createElementsOrder(
      {
        orderId: data.orderId,
        customer: {
          ...data.customer,
          ...(customerId ? { customerId } : {}),
        },
        idempotencyKey: data.idempotencyKey || data.IdempotentKey,
        items,
        currency: data.currency,
        shippingFee: data.shippingFee,
        shippingMethod: data.shippingMethod,
        taxRate: data.taxRate,
        discount: data.discount,
        couponCode: data.couponCode,
        metadata: data.metadata,
      },
      data.successUrl
    );

    if (result.type === 'checkout_in_progress') {
      res.status(409).json({
        success: false,
        error: {
          code: 'CHECKOUT_IN_PROGRESS',
          message:
            result.message ||
            'A checkout session is currently being created for this cart. Please retry in a moment.',
        },
      });
      return;
    }

    const statusCode = result.type === 'already_paid' ? 200 : result.type === 'reused' ? 200 : 201;

    res.status(statusCode).json({
      success: true,
      data: {
        type: result.type,
        orderId: result.order.id,
        orderNumber: result.order.orderNumber,
        total: result.order.total,
        currency: result.order.currency,
        clientSecret: result.clientSecret,
        sessionId: result.sessionId,
        paymentIntentId: result.paymentIntentId || result.order.payment?.stripePaymentIntentId,
        cartFingerprint: result.order.cartFingerprint,
        attempt: result.order.attempt || {
          count: result.order.checkoutAttempt || result.order.payment?.attempt || 1,
          reason: 'INITIAL_CHECKOUT',
          lastAttemptAt: new Date(),
        },
        checkoutAttempt: result.order.attempt?.count || result.order.checkoutAttempt || result.order.payment?.attempt || 1,
        isAlreadyPaid: result.type === 'already_paid',
      },
    });
  });

  static confirmPayment = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { orderId, paymentMethod = 'card', paymentIntentId } = req.body;
    if (!orderId) {
      res.status(400).json({ success: false, message: 'orderId is required' });
      return;
    }

    let stripeCustomerId: string | undefined;
    let chargeId: string | undefined;
    let amount: number | undefined;
    let currency: string | undefined;
    let receiptUrl: string | undefined;

    // Verify settlement with Stripe to prevent unauthorized confirmation
    if (paymentIntentId) {
      const pi = await stripeService.getPaymentIntent(paymentIntentId);
      if (pi && pi.status !== 'succeeded' && pi.status !== 'processing') {
        const failureReason =
          pi.last_payment_error?.message ||
          `Stripe PaymentIntent status is '${pi.status}'. Payment has not been authorized.`;
        const declineCode = pi.last_payment_error?.decline_code;
        const errorCode = pi.last_payment_error?.code;
        const piChargeId =
          typeof pi.last_payment_error?.charge === 'string'
            ? pi.last_payment_error.charge
            : (pi.last_payment_error?.charge as any)?.id ||
              (typeof pi.latest_charge === 'string'
                ? pi.latest_charge
                : (pi.latest_charge as any)?.id);

        await orderService.handlePaymentFailure({
          orderId,
          stripePaymentIntentId: paymentIntentId,
          stripeChargeId: piChargeId,
          amount: pi.amount,
          currency: pi.currency?.toUpperCase(),
          paymentMethodType:
            pi.last_payment_error?.payment_method?.type ||
            pi.payment_method_types?.[0] ||
            'card',
          attemptId: piChargeId,
          failureReason,
          declineCode,
          errorCode,
          failureCode: errorCode,
          failureMessage: failureReason,
        });

        res.status(400).json({
          success: false,
          message: failureReason,
          declineCode,
        });
        return;
      }
      if (pi) {
        stripeCustomerId = typeof pi.customer === 'string' ? pi.customer : pi.customer?.id;
        amount = pi.amount;
        currency = pi.currency?.toUpperCase();
        chargeId = typeof pi.latest_charge === 'string' ? pi.latest_charge : (pi.latest_charge as any)?.id;
        if (typeof pi.latest_charge === 'object' && pi.latest_charge) {
          receiptUrl = (pi.latest_charge as any).receipt_url;
        }
      }
    }

    const order = await orderService.handlePaymentSuccess({
      orderId,
      paymentMethodType: paymentMethod,
      stripePaymentIntentId: paymentIntentId,
      stripeChargeId: chargeId,
      stripeCustomerId,
      amount,
      currency,
      receiptUrl,
    });
    if (!order) {
      res.status(404).json({ success: false, message: 'Order not found' });
      return;
    }
    ApiResponse.success(res, order, 'Payment confirmed successfully');
  });

  static verifySession = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const sessionId = (req.query.session_id || req.query.sessionId) as string | undefined;
    const orderId = (req.query.order_id || req.query.orderId) as string | undefined;

    const order = await orderService.verifyAndCompleteSession(sessionId, orderId);
    ApiResponse.success(res, order);
  });

  static recordPaymentFailure = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const { orderId, sessionId, paymentIntentId, failureReason, declineCode, errorCode } = req.body;
    if (!orderId) {
      res.status(400).json({ success: false, message: 'orderId is required' });
      return;
    }

    const order = await orderService.handlePaymentFailure({
      orderId,
      stripeSessionId: sessionId,
      stripePaymentIntentId: paymentIntentId,
      failureReason: failureReason || 'Transaction was declined',
      declineCode,
      errorCode,
      failureCode: errorCode,
      failureMessage: failureReason,
    });

    ApiResponse.success(res, order, 'Payment failure attempt recorded');
  });
}
