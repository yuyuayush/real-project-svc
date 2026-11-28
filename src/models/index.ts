/**
 * Central Model Registry
 *
 * Ensures all Mongoose models are properly registered on the mongoose instance
 * with conflict guards to prevent OverwriteModelError.
 */
import mongoose from 'mongoose';

// 1. E-Commerce Core & Inventory Domain Models
import { CategoryModel, CategorySchema, type ICategoryDocument } from './category.schema.js';
import { ProductModel, ProductSchema, type IProductDocument } from './product.schema.js';
import { ProductVariantModel, ProductVariantSchema, type IProductVariantDocument } from './product-variant.schema.js';
import {
  InventoryModel,
  InventorySchema,
  InventoryItemModel,
  InventoryItemSchema,
  type IInventoryDocument,
} from './inventory.schema.js';
import {
  InventoryReservationModel,
  InventoryReservationSchema,
  type IInventoryReservationDocument,
} from './inventory-reservation.schema.js';
import {
  InventoryMovementModel,
  InventoryMovementSchema,
  InventoryLedgerModel,
  InventoryLedgerSchema,
  type IInventoryMovementDocument,
} from './inventory-movement.schema.js';

// 2. Order, Cart, User & Payment Domain Models
import { OrderModel } from './order.schema.js';
import { CartModel } from './cart.schema.js';
import { UserModel } from './user.schema.js';
import { SessionModel } from './session.schema.js';
import { AddressModel } from './address.schema.js';
import { InvoiceModel } from './invoice.schema.js';
import { InvoiceSequenceModel } from './invoice-sequence.schema.js';
import { CreditNoteModel } from './credit-note.schema.js';
import { PaymentAttemptModel } from './payment-attempt.schema.js';
import { WebhookEventModel } from './webhook-event.schema.js';
import { CheckoutReservationModel, CheckoutReservationSchema } from './checkout-reservation.schema.js';
import { RefundModel, RefundSchema, type IRefundDocument } from './refund.schema.js';

// 3. SaaS Subscription & Billing Domain Models
import {
  SubscriptionPlanModel,
  SubscriptionPlanSchema,
  type ISubscriptionPlanDocument,
} from './subscription-plan.schema.js';
import {
  SubscriptionPriceModel,
  SubscriptionPriceSchema,
  type ISubscriptionPriceDocument,
} from './subscription-price.schema.js';
import {
  BillingCustomerModel,
  BillingCustomerSchema,
  type IBillingCustomerDocument,
} from './billing-customer.schema.js';
import {
  SubscriptionModel,
  SubscriptionSchema,
  type ISubscriptionDocument,
} from './subscription.schema.js';
import {
  SubscriptionInvoiceModel,
  SubscriptionInvoiceSchema,
  type ISubscriptionInvoiceDocument,
} from './subscription-invoice.schema.js';
import {
  SubscriptionPaymentModel,
  SubscriptionPaymentSchema,
  type ISubscriptionPaymentDocument,
} from './subscription-payment.schema.js';
import {
  BillingWebhookEventModel,
  BillingWebhookEventSchema,
  type IBillingWebhookEventDocument,
} from './billing-webhook-event.schema.js';
import {
  SubscriptionChangeModel,
  SubscriptionChangeSchema,
  type ISubscriptionChangeDocument,
} from './subscription-change.schema.js';
import {
  SubscriptionCheckoutAttemptModel,
  SubscriptionCheckoutAttemptSchema,
  type ISubscriptionCheckoutAttemptDocument,
  type ISubscriptionCheckoutAttempt,
} from './subscription-checkout-attempt.schema.js';

// Export all models
export {
  CategoryModel,
  CategorySchema,
  ProductModel,
  ProductSchema,
  ProductVariantModel,
  ProductVariantSchema,
  InventoryModel,
  InventorySchema,
  InventoryItemModel,
  InventoryItemSchema,
  InventoryReservationModel,
  InventoryReservationSchema,
  InventoryMovementModel,
  InventoryMovementSchema,
  InventoryLedgerModel,
  InventoryLedgerSchema,
  OrderModel,
  CartModel,
  UserModel,
  SessionModel,
  AddressModel,
  InvoiceModel,
  InvoiceSequenceModel,
  CreditNoteModel,
  PaymentAttemptModel,
  WebhookEventModel,
  CheckoutReservationModel,
  CheckoutReservationSchema,
  RefundModel,
  RefundSchema,
  // Subscription Models
  SubscriptionPlanModel,
  SubscriptionPlanSchema,
  SubscriptionPriceModel,
  SubscriptionPriceSchema,
  BillingCustomerModel,
  BillingCustomerSchema,
  SubscriptionModel,
  SubscriptionSchema,
  SubscriptionInvoiceModel,
  SubscriptionInvoiceSchema,
  SubscriptionPaymentModel,
  SubscriptionPaymentSchema,
  BillingWebhookEventModel,
  BillingWebhookEventSchema,
  SubscriptionChangeModel,
  SubscriptionChangeSchema,
  SubscriptionCheckoutAttemptModel,
  SubscriptionCheckoutAttemptSchema,
};

// Export document types
export type {
  ICategoryDocument,
  IProductDocument,
  IProductVariantDocument,
  IInventoryDocument,
  IInventoryReservationDocument,
  IInventoryMovementDocument,
  IRefundDocument,
  ISubscriptionPlanDocument,
  ISubscriptionPriceDocument,
  IBillingCustomerDocument,
  ISubscriptionDocument,
  ISubscriptionInvoiceDocument,
  ISubscriptionPaymentDocument,
  IBillingWebhookEventDocument,
  ISubscriptionChangeDocument,
  ISubscriptionCheckoutAttemptDocument,
  ISubscriptionCheckoutAttempt,
};

/**
 * Array of the 6 core inventory & catalog models with their authoritative collection names
 */
export const INVENTORY_MODELS = [
  { name: 'Category', model: CategoryModel, collection: 'categories' },
  { name: 'Product', model: ProductModel, collection: 'products' },
  { name: 'ProductVariant', model: ProductVariantModel, collection: 'productvariants' },
  { name: 'Inventory', model: InventoryModel, collection: 'inventories' },
  { name: 'InventoryReservation', model: InventoryReservationModel, collection: 'inventoryreservations' },
  { name: 'InventoryMovement', model: InventoryMovementModel, collection: 'inventorymovements' },
] as const;

/**
 * Ensures all models are actively registered on the mongoose instance
 */
export function registerAllModels(): void {
  // Accessing model properties forces evaluation and registration
  const registered = Object.keys(mongoose.models);
  return;
}
