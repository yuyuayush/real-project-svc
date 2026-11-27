import mongoose, { Schema } from 'mongoose';
import { Order, type IOrderDocument } from '../types/index.js';
import { OrderStatus, PaymentProvider, PaymentStatus, FulfillmentStatus } from '../constants/order-status.js';

export type { IOrderDocument };

const OrderItemSchema = new Schema(
  {
    id: { type: String, required: true },
    productId: {
      type: String,
      required: true,
      default: function (this: Record<string, unknown>) {
        return this.id;
      },
    },
    variantId: { type: String },
    sku: { type: String },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    price: { type: Number, required: true, min: 0 },
    unitPrice: {
      type: Number,
      min: 0,
      default: function (this: Record<string, unknown>) {
        return typeof this.price === 'number' ? this.price : 0;
      },
    },
    quantity: { type: Number, required: true, min: 1, default: 1 },
    totalPrice: {
      type: Number,
      min: 0,
      default: function (this: Record<string, unknown>) {
        const uPrice = typeof this.unitPrice === 'number' ? this.unitPrice : (typeof this.price === 'number' ? this.price : 0);
        const qty = typeof this.quantity === 'number' ? this.quantity : 1;
        return uPrice * qty;
      },
    },
    imageUrl: { type: String },
    image: {
      type: String,
      default: function (this: Record<string, unknown>) {
        return this.imageUrl;
      },
    },
    variantSnapshot: { type: Schema.Types.Mixed },
  },
  { _id: false }
);

const AddressSnapshotSchema = new Schema(
  {
    fullName: { type: String, trim: true },
    phone: { type: String, trim: true },
    line1: { type: String, required: true, trim: true },
    line2: { type: String, trim: true },
    city: { type: String, required: true, trim: true },
    state: { type: String, trim: true },
    postalCode: { type: String, required: true, trim: true },
    country: { type: String, required: true, default: 'US', trim: true },
  },
  { _id: false }
);

const CancellationSchema = new Schema(
  {
    cancelledAt: { type: Date, required: true, default: Date.now },
    reason: { type: String, trim: true },
  },
  { _id: false }
);

const CheckoutInfoSchema = new Schema(
  {
    cartFingerprint: { type: String },
    sessionId: { type: String },
    sessionUrl: { type: String },
    sessionStatus: { type: String },
    expiresAt: { type: Date },
  },
  { _id: false }
);

const CustomerSchema = new Schema(
  {
    customerId: { type: String, index: true, sparse: true },
    stripeCustomerId: { type: String, index: true, sparse: true },
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, index: true, trim: true, lowercase: true },
    phone: { type: String, trim: true },
    address: {
      line1: { type: String, trim: true },
      line2: { type: String, trim: true },
      city: { type: String, trim: true },
      state: { type: String, trim: true },
      postalCode: { type: String, trim: true },
      country: { type: String, trim: true },
    },
  },
  { _id: false }
);

const PaymentDetailsSchema = new Schema(
  {
    provider: { type: String, enum: Object.values(PaymentProvider), default: PaymentProvider.STRIPE },
    transactionId: { type: String },
    balanceTransactionId: { type: String },
    stripeSessionId: { type: String },
    stripePaymentIntentId: { type: String },
    sessionStatus: { type: String },
    paymentStatus: {
      type: String,
      enum: [...Object.values(PaymentStatus), 'paid', 'failed', 'refunded', 'unpaid', 'pending', 'processing'],
      default: PaymentStatus.PENDING,
    },
    attempt: { type: Number, default: 1 },
    stripeChargeId: { type: String },
    paymentMethodType: { type: String },
    receiptUrl: { type: String },
    paidAt: { type: Date },
    failureReason: { type: String },
    failureMessage: { type: String },
    declineCode: { type: String },
    errorCode: { type: String },
    failureCode: { type: String },
    refundId: { type: String },
    refundAmount: { type: Number },
    refundedAt: { type: Date },
    refundReason: { type: String },
  },
  { _id: false }
);

const OrderAttemptHistorySchema = new Schema(
  {
    attemptId: { type: String },
    attemptNumber: { type: Number, required: true },
    orderId: { type: String },
    status: { type: String, default: 'INITIATED' },
    transactionId: { type: String },
    balanceTransactionId: { type: String },
    sessionId: { type: String },
    paymentIntentId: { type: String },
    chargeId: { type: String },
    reason: { type: String, required: true },
    failureCode: { type: String },
    errorCode: { type: String },
    declineCode: { type: String },
    failureMessage: { type: String },
    failureReason: { type: String },
    amount: { type: Number },
    currency: { type: String },
    paymentMethodType: { type: String },
    timestamp: { type: Date, default: Date.now },
  },
  { _id: false }
);

const OrderAttemptFailureSchema = new Schema(
  {
    reason: { type: String, required: true },
    declineCode: { type: String },
    errorCode: { type: String },
    failureCode: { type: String },
    failureReason: { type: String },
    failureMessage: { type: String },
    chargeId: { type: String },
    failedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const OrderAttemptSchema = new Schema(
  {
    count: { type: Number, default: 1, required: true },
    status: { type: String, default: 'INITIATED' },
    reason: { type: String, default: 'INITIAL_CHECKOUT', required: true },
    failureReason: { type: String },
    failureMessage: { type: String },
    declineCode: { type: String },
    errorCode: { type: String },
    failureCode: { type: String },
    failure: { type: OrderAttemptFailureSchema },
    lastAttemptAt: { type: Date, default: Date.now },
    history: { type: [OrderAttemptHistorySchema], default: () => [] },
  },
  { _id: false }
);

const OrderSchema = new Schema(
  {
    id: { type: String, required: true, unique: true, index: true },
    orderNumber: { type: String, required: true, unique: true, index: true },
    userId: { type: String, ref: 'User', index: true, sparse: true },
    user: { type: Schema.Types.ObjectId, ref: 'User' },
    status: {
      type: String,
      enum: Object.values(OrderStatus),
      default: OrderStatus.PENDING,
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: Object.values(PaymentStatus),
      default: PaymentStatus.PENDING,
    },
    fulfillmentStatus: {
      type: String,
      enum: Object.values(FulfillmentStatus),
      default: FulfillmentStatus.UNFULFILLED,
    },
    customer: { type: CustomerSchema, required: true },
    shippingAddress: { type: AddressSnapshotSchema },
    billingAddress: { type: AddressSnapshotSchema },
    items: { type: [OrderItemSchema], required: true },
    subtotal: { type: Number, required: true, min: 0 },
    tax: { type: Number, required: true, default: 0, min: 0 },
    shipping: { type: Number, required: true, default: 0, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    couponCode: { type: String },
    shippingMethod: { type: String, default: 'standard' },
    total: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, uppercase: true, default: 'USD' },
    cartFingerprint: { type: String, index: true },
    expiresAt: { type: Date, index: true },
    checkoutAttempt: { type: Number, default: 1 },
    cancellation: { type: CancellationSchema },
    checkout: { type: CheckoutInfoSchema },
    customerNotes: { type: String, trim: true },
    attempt: {
      type: OrderAttemptSchema,
      default: () => ({
        count: 1,
        reason: 'INITIAL_CHECKOUT',
        lastAttemptAt: new Date(),
        history: [],
      }),
    },
    payment: { type: PaymentDetailsSchema, default: () => ({}) },
    idempotencyKey: { type: String, index: true, sparse: true },
    metadata: { type: Schema.Types.Mixed },
    createdAt: { type: Date, default: Date.now, index: true },
    updatedAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
    collection: 'orders',
    toJSON: {
      virtuals: true,
      transform: (_doc, ret) => {
        // Strip mongo internal _id and __v from output
        delete (ret as Record<string, unknown>)._id;
        delete (ret as Record<string, unknown>).__v;
        return ret;
      },
    },
  }
);

// Unique index on (customer.customerId, idempotencyKey) - partial filter ensures documents without idempotencyKey are never indexed
OrderSchema.index(
  { 'customer.customerId': 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: {
      'customer.customerId': { $type: 'string' },
      idempotencyKey: { $type: 'string' },
    },
  }
);

// User order history index
OrderSchema.index({ userId: 1, createdAt: -1 });

// Customer order history index
OrderSchema.index({ 'customer.customerId': 1, createdAt: -1 });

// Payment intent, session, and transaction sparse lookup indexes
OrderSchema.index({ 'payment.stripePaymentIntentId': 1 }, { sparse: true });
OrderSchema.index({ 'payment.stripeSessionId': 1 }, { sparse: true });
OrderSchema.index({ 'payment.transactionId': 1 }, { sparse: true });

// Status lookup indexes
OrderSchema.index({ paymentStatus: 1 });
OrderSchema.index({ fulfillmentStatus: 1 });

// Prevent duplicate active (PENDING) orders for the same customer with identical cart fingerprint
OrderSchema.index(
  { 'customer.customerId': 1, cartFingerprint: 1 },
  {
    unique: true,
    partialFilterExpression: {
      status: OrderStatus.PENDING,
      cartFingerprint: { $type: 'string' },
      'customer.customerId': { $type: 'string' },
    },
  }
);

// Index for customer and payment intent search (requires payment intent string to prevent duplicate null conflicts)
OrderSchema.index(
  { 'customer.customerId': 1, 'payment.stripePaymentIntentId': 1 },
  {
    unique: true,
    sparse: true,
    partialFilterExpression: {
      status: { $in: ['pending', 'paid', 'PENDING', 'PAID'] },
      'payment.stripePaymentIntentId': { $type: 'string' },
    },
  }
);

// Fast lookup for customer's latest pending orders when reusing orders
OrderSchema.index({ 'customer.customerId': 1, status: 1, createdAt: -1 });

export const OrderModel = mongoose.model<IOrderDocument>('Order', OrderSchema);
