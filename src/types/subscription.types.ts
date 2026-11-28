import {
  SubscriptionStatus,
  BillingInterval,
  SubscriptionInvoiceStatus,
  SubscriptionPaymentStatus,
  BillingWebhookStatus,
  SubscriptionChangeType,
  SubscriptionChangeStatus,
  TaxExemptionStatus,
  ProrationBehavior,
  InvoiceBillingReason,
} from '../constants/subscription-enums.js';

// ============================================================================
// 1. Subscription Plan Types
// ============================================================================

export interface IPlanFeature {
  code: string;
  name: string;
  description?: string;
  included: boolean;
  limit?: number | string;
}

export interface IPlanLimits {
  maxUsers?: number;
  maxStorageBytes?: number;
  apiCallsPerMonth?: number;
  customDomains?: number;
  teamWorkspaces?: number;
  features?: Record<string, boolean | number | string>;
}

export interface ISubscriptionPlan {
  id: string;
  name: string;
  code: string; // STARTER, PRO, BUSINESS, ENTERPRISE
  description?: string;
  features: string[] | IPlanFeature[];
  limits: IPlanLimits;
  active: boolean;
  isPublic: boolean;
  displayOrder: number;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

// ============================================================================
// 2. Subscription Price Types
// ============================================================================

export interface ISubscriptionPrice {
  id: string;
  planId: string;
  stripeProductId: string;
  stripePriceId: string;
  currency: string;
  unitAmount: number; // Smallest unit (e.g. cents)
  billingInterval: BillingInterval;
  intervalCount: number; // e.g. 1 (monthly) or 1 (yearly) or 3 (quarterly)
  trialDays?: number;
  active: boolean;
  isDefault: boolean;
  nickname?: string;
  effectiveFrom?: Date;
  effectiveUntil?: Date;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

// ============================================================================
// 3. Billing Customer Types
// ============================================================================

export interface IBillingAddress {
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode: string;
  country: string; // ISO 2-letter
}

export interface ITaxIdInfo {
  type: string; // e.g. 'eu_vat', 'us_ein', 'in_gst'
  value: string;
  verificationStatus?: 'verified' | 'pending' | 'unverified';
}

export interface IBillingCustomer {
  id: string;
  userId: string;
  stripeCustomerId: string;
  email: string;
  name?: string;
  phone?: string;
  currency?: string;
  billingAddress?: IBillingAddress;
  taxInfo?: {
    taxExemption: TaxExemptionStatus;
    taxIds?: ITaxIdInfo[];
  };
  balance?: number; // In cents (negative = credit balance)
  delinquent?: boolean;
  defaultPaymentMethodId?: string;
  isDefault: boolean;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

// ============================================================================
// 4. Subscription Types
// ============================================================================

export interface ISubscription {
  id: string;
  userId: string;
  billingCustomerId: string;
  stripeCustomerId: string;
  stripeSubscriptionId: string;
  stripeProductId?: string;
  stripePriceId: string;
  planId: string;
  priceId: string;

  // Subscription State
  status: SubscriptionStatus;
  quantity: number;
  currency: string;
  unitAmount: number;
  billingInterval: BillingInterval;
  intervalCount: number;

  // Billing Period
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  trialStart?: Date;
  trialEnd?: Date;

  // Cancellation & Lifecycle
  cancelAtPeriodEnd: boolean;
  cancelAt?: Date;
  canceledAt?: Date;
  endedAt?: Date;
  cancellationReason?: string;
  pausedAt?: Date;
  resumesAt?: Date;

  // Payment Tracking
  latestInvoiceId?: string;
  latestPaymentIntentId?: string;
  defaultPaymentMethodId?: string;

  metadata?: Record<string, unknown>;
  syncedAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

// ============================================================================
// 5. Subscription Invoice Types
// ============================================================================

export interface ISubscriptionInvoiceLineItem {
  id?: string;
  stripeLineItemId?: string;
  description: string;
  amount: number;
  currency: string;
  quantity: number;
  unitAmount: number;
  stripePriceId?: string;
  proration?: boolean;
  periodStart?: Date;
  periodEnd?: Date;
}

export interface ISubscriptionInvoice {
  id: string;
  userId: string;
  billingCustomerId?: string;
  subscriptionId?: string;
  stripeInvoiceId: string;
  stripeCustomerId: string;
  stripeSubscriptionId?: string;
  invoiceNumber?: string;
  status: SubscriptionInvoiceStatus;
  currency: string;
  subtotal: number;
  total: number;
  amountPaid: number;
  amountDue: number;
  amountRemaining: number;
  tax: number;
  discount: number;
  billingReason?: InvoiceBillingReason | string;
  invoicePdfUrl?: string;
  hostedInvoiceUrl?: string;
  periodStart: Date;
  periodEnd: Date;
  dueDate?: Date;
  paidAt?: Date;
  attemptCount: number;
  nextPaymentAttempt?: Date;
  lines?: ISubscriptionInvoiceLineItem[];
  metadata?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

// ============================================================================
// 6. Subscription Payment Types
// ============================================================================

export interface IPaymentMethodDetails {
  brand?: string;
  last4?: string;
  expMonth?: number;
  expYear?: number;
  funding?: string;
  country?: string;
}

export interface ISubscriptionPayment {
  id: string;
  userId: string;
  billingCustomerId?: string;
  subscriptionId?: string;
  invoiceId?: string; // Local or Stripe Invoice ID
  stripePaymentIntentId?: string;
  stripeChargeId?: string;
  stripeCustomerId: string;
  amount: number;
  currency: string;
  status: SubscriptionPaymentStatus;
  paymentMethodType?: string;
  paymentMethodDetails?: IPaymentMethodDetails;
  failureCode?: string;
  failureMessage?: string;
  paidAt?: Date;
  refundedAmount: number;
  receiptUrl?: string;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

// ============================================================================
// 7. Billing Webhook Event Types
// ============================================================================

export interface IBillingWebhookEvent {
  id: string;
  stripeEventId: string;
  eventType: string;
  objectId?: string;
  processingStatus: BillingWebhookStatus;
  attempts: number;
  lastAttemptAt?: Date;
  processedAt?: Date;
  errorMessage?: string;
  payload?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

// ============================================================================
// 8. Subscription Change Types
// ============================================================================

export interface ISubscriptionChange {
  id: string;
  userId: string;
  subscriptionId: string;
  previousPlanId?: string;
  newPlanId?: string;
  previousPriceId?: string;
  newPriceId?: string;
  changeType: SubscriptionChangeType;
  status: SubscriptionChangeStatus;
  prorationBehavior?: ProrationBehavior;
  effectiveAt: Date;
  requestedAt: Date;
  completedAt?: Date;
  failureReason?: string;
  stripeOperationId?: string;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}
