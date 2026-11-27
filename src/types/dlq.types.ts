/**
 * Production-Grade Dead Letter Queue (DLQ) Types and Enums
 */

export enum DeadLetterStatus {
  PENDING = 'pending',
  RETRYING = 'retrying',
  RETRY_SCHEDULED = 'retry_scheduled',
  RESOLVED = 'resolved',
  DISCARDED = 'discarded',
  MANUAL_REVIEW = 'manual_review',
  RECOVERY_FAILED = 'recovery_failed',
}

export enum DLQFailureCategory {
  NETWORK_TIMEOUT = 'NETWORK_TIMEOUT',
  RATE_LIMIT = 'RATE_LIMIT',
  UPSTREAM_SERVER_ERROR = 'UPSTREAM_SERVER_ERROR',
  PERMANENT_VALIDATION = 'PERMANENT_VALIDATION',
  BUSINESS_STATE_CONFLICT = 'BUSINESS_STATE_CONFLICT',
  CONFIGURATION_ERROR = 'CONFIGURATION_ERROR',
  AUTHENTICATION_ERROR = 'AUTHENTICATION_ERROR',
  UNKNOWN = 'UNKNOWN',
}

export enum DLQEntityType {
  ORDER = 'order',
  PAYMENT = 'payment',
  REFUND = 'refund',
  RESERVATION = 'reservation',
  INVOICE = 'invoice',
  CUSTOMER = 'customer',
  SYSTEM = 'system',
}

export interface DLQAdminUser {
  id: string;
  email: string;
  name: string;
  role?: string;
}

export interface DLQRetryHistoryItem {
  attempt: number;
  failedAt: Date;
  error: string;
  category?: DLQFailureCategory;
}

export interface DLQAuditEntry {
  id: string;
  action: 'retry' | 'reconcile' | 'resolve' | 'discard' | 'mark_review';
  performedBy: DLQAdminUser;
  timestamp: Date;
  notes?: string;
  result: 'success' | 'failed' | 'blocked';
  beforeStatus: DeadLetterStatus;
  afterStatus: DeadLetterStatus;
  metadata?: Record<string, any>;
}

export interface IDeadLetterJob {
  id: string;
  jobId: string; // Original BullMQ job ID
  queueName: string; // Source BullMQ queue name
  jobName: string;
  jobType: string;
  entityType: DLQEntityType;
  entityId: string;
  orderId?: string;
  orderNumber?: string;
  paymentIntentId?: string;
  refundId?: string;
  reservationId?: string;
  customerId?: string;
  customerEmail?: string;
  safePayload: Record<string, any>;
  failureCategory: DLQFailureCategory;
  failureReason: string;
  errorStack?: string;
  attemptsMade: number;
  maxAttempts: number;
  status: DeadLetterStatus;
  recoveryCount: number;
  lastRecoveryAt?: Date;
  lastRecoveryResult?: {
    success: boolean;
    message: string;
    recoveredAt: Date;
    action: string;
  };
  resolvedAt?: Date;
  resolvedBy?: DLQAdminUser;
  resolutionNotes?: string;
  discardedAt?: Date;
  discardedBy?: DLQAdminUser;
  discardReason?: string;
  claimToken?: string | null;
  claimedAt?: Date | null;
  retryHistory: DLQRetryHistoryItem[];
  auditHistory: DLQAuditEntry[];
  firstFailedAt: Date;
  lastFailedAt: Date;
  jobCreatedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface RecordFailureInput {
  jobId: string;
  queueName: string;
  jobName?: string;
  jobType?: string;
  entityType?: DLQEntityType;
  entityId?: string;
  orderId?: string;
  orderNumber?: string;
  paymentIntentId?: string;
  refundId?: string;
  reservationId?: string;
  customerEmail?: string;
  rawPayload: Record<string, any>;
  error: unknown;
  attemptsMade?: number;
  maxAttempts?: number;
  jobCreatedAt?: Date;
}

export interface DLQQueryFilter {
  page?: number;
  limit?: number;
  status?: DeadLetterStatus;
  queueName?: string;
  jobType?: string;
  failureCategory?: DLQFailureCategory;
  entityType?: DLQEntityType;
  search?: string;
  startDate?: string;
  endDate?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

export interface DLQStatsResponse {
  totalUnresolved: number;
  failedToday: number;
  pendingReview: number;
  retrying: number;
  recovered: number;
  recoveryFailed: number;
  discarded: number;
  totalRecords: number;
  byQueue: Record<string, number>;
  byCategory: Record<string, number>;
}

export interface DLQRecoveryValidationResult {
  isSafeToRetry: boolean;
  canReconcileInstead: boolean;
  reconciliationAction?: string;
  reason: string;
  businessContext?: Record<string, any>;
}

export interface DLQRecoveryResult {
  success: boolean;
  jobId: string;
  dlqId: string;
  actionTaken: 'requeued' | 'reconciled' | 'blocked';
  message: string;
  entityState?: Record<string, any>;
}
