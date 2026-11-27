import { Order } from '../../../types/index.js';

export enum EmailJobType {
  ORDER_RECEIPT = 'order-receipt',
  PAYMENT_FAILED = 'payment-failed',
  REFUND_CONFIRMATION = 'refund-confirmation',
  CUSTOM_TRANSACTIONAL = 'custom-transactional',
}

export interface BaseJobData {
  correlationId?: string;
  enqueuedAt?: Date | string;
}

export interface OrderReceiptJobData extends BaseJobData {
  jobType: EmailJobType.ORDER_RECEIPT;
  order: Order;
}

export interface PaymentFailedJobData extends BaseJobData {
  jobType: EmailJobType.PAYMENT_FAILED;
  order: Order;
  reason?: string;
}

export interface RefundConfirmationJobData extends BaseJobData {
  jobType: EmailJobType.REFUND_CONFIRMATION;
  order: Order;
  refundAmount?: number;
  reason?: string;
}

export interface CustomTransactionalEmailJobData extends BaseJobData {
  jobType: EmailJobType.CUSTOM_TRANSACTIONAL;
  to: string;
  subject: string;
  html: string;
  text?: string;
  tag?: string;
  headers?: Record<string, string>;
}

export type EmailJobPayload =
  | OrderReceiptJobData
  | PaymentFailedJobData
  | RefundConfirmationJobData
  | CustomTransactionalEmailJobData;

export interface EmailJobResult {
  success: boolean;
  messageId?: string;
  jobType: EmailJobType;
  recipient: string;
  sentAt: Date;
  error?: string;
}

export enum JobPriority {
  CRITICAL = 1,
  HIGH = 2,
  NORMAL = 3,
  LOW = 4,
}

export enum InvoiceJobType {
  GENERATE_PDF = 'invoice-generate-pdf',
  REGENERATE_PDF = 'invoice-regenerate-pdf',
  CREATE_INVOICE = 'invoice-create',
}

export interface InvoiceGeneratePdfJobData extends BaseJobData {
  jobType: InvoiceJobType.GENERATE_PDF;
  invoiceId: string;
  orderId: string;
}

export interface InvoiceRegeneratePdfJobData extends BaseJobData {
  jobType: InvoiceJobType.REGENERATE_PDF;
  invoiceId: string;
}

export interface InvoiceCreateJobData extends BaseJobData {
  jobType: InvoiceJobType.CREATE_INVOICE;
  order: Order;
}

export type InvoiceJobPayload =
  | InvoiceGeneratePdfJobData
  | InvoiceRegeneratePdfJobData
  | InvoiceCreateJobData;

export interface InvoiceJobResult {
  success: boolean;
  invoiceId: string;
  invoiceNumber?: string;
  pdfPath?: string;
  jobType: InvoiceJobType;
  generatedAt: Date;
  error?: string;
}

export enum ReservationJobType {
  EXPIRE_RESERVATION = 'expire-reservation',
  SWEEP_EXPIRED_RESERVATIONS = 'sweep-expired-reservations',
}

export interface ReservationExpirationJobData extends BaseJobData {
  jobType: ReservationJobType;
  reservationId?: string;
  orderId?: string;
}

export interface ReservationJobResult {
  success: boolean;
  processedCount: number;
  expiredReservations: string[];
  jobType: ReservationJobType;
  completedAt: Date;
  error?: string;
}

export enum ReconciliationJobType {
  SCHEDULED_CYCLE = 'reconciliation-scheduled-cycle',
  TRIGGER_IMMEDIATE = 'reconciliation-trigger-immediate',
}

export interface ReconciliationJobData extends BaseJobData {
  jobType: ReconciliationJobType;
  cutoffMinutes?: number;
  initiatedBy?: string;
}

export interface ReconciliationJobResult {
  success: boolean;
  timestamp: string;
  scenarioA_expiredReleased: number;
  scenarioB_crashedRecovered: number;
  scenarioC_latePaymentHandled: number;
  scenarioD_orderStateSynced: number;
  scenarioE_discrepancies: number;
  tracesCount: number;
  durationMs: number;
  error?: string;
}

export interface QueueHealthStats {
  queueName: string;
  isPaused: boolean;
  waiting: number;
  active: number;
  completed: number;
  failed: number;
  delayed: number;
}

export enum RefundJobType {
  LATE_PAYMENT_EXPIRED_ORDER = 'refund-late-payment-expired-order',
  ORDER_CANCELLATION = 'refund-order-cancellation',
  ADMIN_REQUESTED = 'refund-admin-requested',
  ORDER_RETURN = 'refund-order-return',
  REFUND_RECONCILIATION_SWEEP = 'refund-reconciliation-sweep',
}

export interface LatePaymentRefundJobData extends BaseJobData {
  jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER;
  orderId: string;
  orderNumber: string;
  paymentIntentId: string;
  stripeChargeId?: string;
  amount: number; // in cents or currency minor unit
  currency: string;
  customerEmail?: string;
  reason: string;
  reservationId?: string;
  shortageReason?: string;
  correlationId: string;
}

export interface OrderCancellationRefundJobData extends BaseJobData {
  jobType: RefundJobType.ORDER_CANCELLATION;
  orderId: string;
  orderNumber: string;
  paymentIntentId: string;
  stripeChargeId?: string;
  amount: number;
  currency: string;
  customerEmail?: string;
  reason: string;
  correlationId: string;
}

export interface AdminRequestedRefundJobData extends BaseJobData {
  jobType: RefundJobType.ADMIN_REQUESTED;
  orderId: string;
  orderNumber: string;
  paymentIntentId: string;
  stripeChargeId?: string;
  amount: number;
  currency: string;
  customerEmail?: string;
  reason: string;
  requestedBy: string;
  correlationId: string;
}

export interface OrderReturnRefundJobData extends BaseJobData {
  jobType: RefundJobType.ORDER_RETURN;
  orderId: string;
  orderNumber: string;
  paymentIntentId: string;
  stripeChargeId?: string;
  amount: number;
  currency: string;
  customerEmail?: string;
  reason: string;
  correlationId: string;
}

export interface RefundReconciliationSweepJobData extends BaseJobData {
  jobType: RefundJobType.REFUND_RECONCILIATION_SWEEP;
  cutoffMinutes?: number;
  limit?: number;
  initiatedBy?: string;
  correlationId: string;
}

export type RefundJobPayload =
  | LatePaymentRefundJobData
  | OrderCancellationRefundJobData
  | AdminRequestedRefundJobData
  | OrderReturnRefundJobData
  | RefundReconciliationSweepJobData;

export interface RefundJobResult {
  success: boolean;
  refundId?: string;
  orderId?: string;
  paymentIntentId?: string;
  amount?: number;
  status: string;
  processedAt: string;
  error?: string;
  reconciledCount?: number;
}
