import { OrderAttemptReason } from './order.types.js';

export interface IPaymentAttempt {
  id: string; // Unique identifier (UUID)
  attemptId: string; // Stripe charge/attempt ID or unique attempt identifier
  orderId: string; // Order reference
  userId?: string; // User reference
  attemptNumber: number; // 1, 2, 3...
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
  amount: number; // in cents/paise
  currency: string;
  paymentMethodType?: string;
  metadata?: Record<string, unknown>;
  timestamp: Date;
}
