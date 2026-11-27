import { OrderStatus, PaymentProvider, PaymentStatus, FulfillmentStatus } from '../constants/order-status.js';
import type { Document } from 'mongoose';

export type OrderAttemptReason =
  | 'INITIAL_CHECKOUT'
  | 'PAID'
  | 'FAILED'
  | 'PAYMENT_SUCCESS'
  | 'SESSION_EXPIRED_REPLACEMENT'
  | 'PAYMENT_FAILED_RETRY'
  | 'INSUFFICIENT_FUNDS'
  | 'INSUFFICIENT_FUNDS_RETRY'
  | 'CARD_DECLINED'
  | 'EXPIRED_CARD'
  | 'INCORRECT_CVC'
  | 'INCORRECT_NUMBER'
  | 'PROCESSING_ERROR'
  | 'AUTHENTICATION_REQUIRED'
  | 'PAYMENT_FAILED'
  | 'SESSION_MISSING_REPLACEMENT'
  | 'MANUAL_RETRY'
  | string;

export interface OrderAttemptFailure {
  reason: string;
  declineCode?: string;
  errorCode?: string;
  failureCode?: string;
  failureReason?: string;
  failureMessage?: string;
  chargeId?: string;
  failedAt: Date;
}

export interface OrderAttemptHistory {
  attemptId?: string;
  attemptNumber: number;
  orderId?: string;
  status: 'FAILED' | 'SUCCEEDED' | 'INITIATED' | string;
  transactionId?: string;
  balanceTransactionId?: string;
  sessionId?: string;
  paymentIntentId?: string;
  chargeId?: string;
  reason: OrderAttemptReason | string;
  failureCode?: string;
  errorCode?: string;
  declineCode?: string;
  failureMessage?: string;
  failureReason?: string;
  amount?: number;
  currency?: string;
  paymentMethodType?: string;
  timestamp: Date;
}

export interface OrderAttemptDetails {
  count: number;
  status?: string;
  reason: OrderAttemptReason | string;
  failureReason?: string;
  failureMessage?: string;
  declineCode?: string;
  errorCode?: string;
  failureCode?: string;
  failure?: OrderAttemptFailure;
  lastAttemptAt: Date;
  history?: OrderAttemptHistory[];
}

export interface CustomerAddress {
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode: string;
  country: string;
}

export interface AddressSnapshot {
  fullName: string;
  phone?: string;
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode: string;
  country: string;
}

export interface CustomerInfo {
  customerId?: string;
  stripeCustomerId?: string;
  name: string;
  email: string;
  phone?: string;
  address?: CustomerAddress;
}

export interface OrderItem {
  id: string; // Order item identifier (UUID)
  productId?: string; // Product identifier snapshot
  variantId?: string; // Variant identifier snapshot
  sku?: string; // Product/variant SKU snapshot
  name: string; // Product name snapshot
  description?: string; // Product description snapshot
  price: number; // in cents/paise (integer minor units, e.g. 1999 = $19.99)
  unitPrice?: number; // Unit price in cents/paise
  quantity: number; // Quantity ordered (min 1)
  totalPrice?: number; // Total price (unitPrice * quantity) in cents/paise
  imageUrl?: string; // Product image URL
  image?: string; // Alias for imageUrl
  variantSnapshot?: Record<string, unknown>; // Snapshot of variant attributes (size, color, etc.)
}

export interface PaymentDetails {
  provider: PaymentProvider;
  transactionId?: string;
  balanceTransactionId?: string;
  stripeSessionId?: string;
  stripePaymentIntentId?: string;
  sessionStatus?: string;
  paymentStatus?: string;
  attempt?: number;
  stripeChargeId?: string;
  paymentMethodType?: string;
  receiptUrl?: string;
  paidAt?: Date;
  failureReason?: string;
  failureMessage?: string;
  declineCode?: string;
  errorCode?: string;
  failureCode?: string;
  refundId?: string;
  refundAmount?: number;
  refundedAt?: Date;
  refundReason?: string;
}

export interface OrderCancellation {
  cancelledAt: Date;
  reason?: string;
}

export interface OrderCheckoutInfo {
  cartFingerprint?: string;
  sessionId?: string;
  sessionUrl?: string;
  sessionStatus?: string;
  expiresAt?: Date;
}

export interface OrderPricing {
  subtotal: number;
  discount: number;
  shipping: number;
  tax: number;
  total: number;
  currency: string;
}

export interface Order {
  id: string;
  orderNumber: string;
  userId?: string;
  user?: string; // ObjectId string reference
  status: OrderStatus;
  orderStatus?: OrderStatus; // alias
  paymentStatus?: PaymentStatus;
  fulfillmentStatus?: FulfillmentStatus;
  customer: CustomerInfo;
  items: OrderItem[];
  subtotal: number;
  tax: number;
  shipping: number;
  discount?: number;
  couponCode?: string;
  shippingMethod?: string;
  total: number;
  currency: string;
  payment: PaymentDetails;
  shippingAddress?: AddressSnapshot;
  billingAddress?: AddressSnapshot;
  cancellation?: OrderCancellation;
  checkout?: OrderCheckoutInfo;
  customerNotes?: string;
  cartFingerprint?: string;
  expiresAt?: Date;
  checkoutAttempt?: number;
  attempt?: OrderAttemptDetails;
  idempotencyKey?: string;
  metadata?: Record<string, any>;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateOrderDTO {
  orderId?: string;
  userId?: string;
  customer: CustomerInfo;
  items: Array<{
    id?: string;
    productId?: string;
    variantId?: string;
    sku?: string;
    name: string;
    description?: string;
    price: number; // in cents/paise
    unitPrice?: number;
    quantity: number;
    totalPrice?: number;
    imageUrl?: string;
    image?: string;
    variantSnapshot?: Record<string, unknown>;
  }>;
  shippingAddress?: AddressSnapshot;
  billingAddress?: AddressSnapshot;
  customerNotes?: string;
  idempotencyKey?: string;
  currency?: string;
  shippingFee?: number; // in cents
  shippingMethod?: string;
  taxRate?: number; // e.g. 0.08 for 8%
  discount?: number;
  couponCode?: string;
  metadata?: Record<string, string>;
}

export interface IOrderDocument extends Omit<Order, 'id'>, Document {
  id: string;
}
