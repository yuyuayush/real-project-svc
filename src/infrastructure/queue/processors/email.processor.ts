import { Job, UnrecoverableError } from 'bullmq';
import {
  EmailJobPayload,
  EmailJobResult,
  EmailJobType,
} from '../types/queue.types.js';
import { emailService } from '../../../services/email.service.js';
import { logger } from '../../../config/logger.js';

/**
 * Mask an email address for safe, privacy-compliant logging.
 * e.g., 'john.doe@example.com' -> 'jo***@example.com'
 */
function maskEmail(email: string): string {
  if (!email || !email.includes('@')) return 'unknown';
  const [local, domain] = email.split('@');
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

/**
 * Determine if an email delivery error is permanent (unrecoverable).
 */
function isPermanentError(errorMessage: string): boolean {
  const lower = errorMessage.toLowerCase();
  const permanentCodes = [
    'invalid email',
    'does not exist',
    'blacklisted',
    'syntax error',
    'suppressed',
    'rejected recipient',
  ];
  return permanentCodes.some((code) => lower.includes(code));
}

/**
 * BullMQ processor for processing asynchronous email jobs.
 */
export async function processEmailJob(
  job: Job<EmailJobPayload, EmailJobResult>
): Promise<EmailJobResult> {
  const { data, id, attemptsMade } = job;
  const startTime = Date.now();

  logger.info(
    {
      jobId: id,
      jobType: data.jobType,
      attempt: attemptsMade + 1,
    },
    '⚙️ Processing email job'
  );

  let recipient = '';
  let sendResult: { success: boolean; messageId?: string; error?: string };

  switch (data.jobType) {
    case EmailJobType.ORDER_RECEIPT: {
      recipient = data.order?.customer?.email || '';
      if (!recipient) {
        throw new UnrecoverableError('Permanent Error: Missing customer recipient email in order data.');
      }
      sendResult = await emailService.sendOrderReceipt(data.order);
      break;
    }

    case EmailJobType.PAYMENT_FAILED: {
      recipient = data.order?.customer?.email || '';
      if (!recipient) {
        throw new UnrecoverableError('Permanent Error: Missing customer recipient email in order data.');
      }
      sendResult = await emailService.sendPaymentFailureAlert(data.order, data.reason);
      break;
    }

    case EmailJobType.REFUND_CONFIRMATION: {
      recipient = data.order?.customer?.email || '';
      if (!recipient) {
        throw new UnrecoverableError('Permanent Error: Missing customer recipient email in order data.');
      }
      sendResult = await emailService.sendRefundConfirmation(
        data.order,
        data.refundAmount,
        data.reason
      );
      break;
    }

    case EmailJobType.CUSTOM_TRANSACTIONAL: {
      recipient = data.to;
      if (!recipient) {
        throw new UnrecoverableError('Permanent Error: Missing recipient email in job payload.');
      }
      sendResult = await emailService.sendRawEmail(data);
      break;
    }

    default: {
      const exhaustiveCheck: never = data;
      throw new UnrecoverableError(`Permanent Error: Unsupported email job type: ${(exhaustiveCheck as any)?.jobType}`);
    }
  }

  const durationMs = Date.now() - startTime;

  if (!sendResult.success) {
    const errorMsg = sendResult.error || 'Unknown email delivery failure';
    logger.warn(
      {
        jobId: id,
        recipient: maskEmail(recipient),
        error: errorMsg,
        durationMs,
      },
      '⚠️ Email job delivery attempt failed'
    );

    if (isPermanentError(errorMsg)) {
      throw new UnrecoverableError(`Permanent delivery failure: ${errorMsg}`);
    }

    // Throw standard error for BullMQ exponential backoff retry
    throw new Error(`Transient delivery failure: ${errorMsg}`);
  }

  logger.info(
    {
      jobId: id,
      messageId: sendResult.messageId,
      recipient: maskEmail(recipient),
      durationMs,
    },
    '✅ Email job processed and delivered successfully'
  );

  return {
    success: true,
    messageId: sendResult.messageId,
    jobType: data.jobType,
    recipient,
    sentAt: new Date(),
  };
}
