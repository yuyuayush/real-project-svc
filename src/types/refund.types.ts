export enum RefundRecordStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  SUCCEEDED = 'SUCCEEDED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
  PENDING_SETTLEMENT = 'PENDING_SETTLEMENT',
  MANUAL_REVIEW_REQUIRED = 'MANUAL_REVIEW_REQUIRED',
  RESOLVED_MANUALLY = 'RESOLVED_MANUALLY',
}

export interface IRefund {
  id: string;
  refundNumber: string;
  orderId: string;
  orderNumber?: string;
  userId?: string;
  customerEmail?: string;
  paymentIntentId: string;
  stripeChargeId?: string;
  stripeRefundId?: string;
  amount: number;
  currency: string;
  reason: string;
  status: RefundRecordStatus;
  idempotencyKey: string;
  jobId?: string;
  attemptCount: number;
  claimToken?: string;
  claimedAt?: Date;
  leaseExpiresAt?: Date;
  failureCode?: string;
  failureReason?: string;
  failureMessage?: string;
  isPermanentFailure?: boolean;
  requiresManualReview?: boolean;
  manualReviewNotes?: string;
  resolvedBy?: string;
  resolvedAt?: Date;
  replayCount?: number;
  lastReplayedAt?: Date;
  metadata?: Record<string, any>;
  requestedAt: Date;
  processedAt?: Date;
  completedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateRefundRecordInput {
  id?: string;
  refundNumber?: string;
  orderId: string;
  orderNumber?: string;
  userId?: string;
  customerEmail?: string;
  paymentIntentId: string;
  stripeChargeId?: string;
  amount: number;
  currency?: string;
  reason: string;
  idempotencyKey: string;
  jobId?: string;
  metadata?: Record<string, any>;
}

export interface DeadLetterRefundQuery {
  page?: number;
  limit?: number;
  status?: RefundRecordStatus;
  search?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

export interface DeadLetterStats {
  totalRequiringReview: number;
  totalFailed: number;
  totalAmountStuckInCents: number;
  byErrorCategory: Record<string, number>;
}

export interface ManualResolveRefundInput {
  resolvedBy: string;
  notes: string;
  stripeRefundId?: string;
}

export interface ReplayRefundResult {
  refundId: string;
  jobId: string;
  replayed: boolean;
  message: string;
}

export interface ListRefundsQuery {
  page?: number;
  limit?: number;
  status?: RefundRecordStatus;
  orderId?: string;
  search?: string;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

export interface InitiateRefundInput {
  orderId: string;
  amount?: number;
  reason?: string;
  customerEmail?: string;
  initiatedBy?: string;
}

export interface InitiateRefundResult {
  refund: IRefund;
  jobId?: string;
  message: string;
  alreadyProcessed?: boolean;
}

