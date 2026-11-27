import { JobsOptions } from 'bullmq';
import { getInvoiceQueue } from '../queues/invoice.queue.js';
import {
  InvoiceJobPayload,
  InvoiceJobType,
  JobPriority,
} from '../types/queue.types.js';
import { Order } from '../../../types/index.js';
import { logger } from '../../../config/logger.js';

export class InvoiceProducer {
  /**
   * Helper to submit an invoice job to BullMQ queue.
   */
  private async addJob(
    name: string,
    payload: InvoiceJobPayload,
    options?: JobsOptions
  ): Promise<string> {
    const jobOptions: JobsOptions = {
      priority: JobPriority.NORMAL,
      ...options,
    };

    try {
      const queue = getInvoiceQueue();
      const job = await queue.add(name, payload, jobOptions);
      logger.debug(
        { jobId: job.id, jobType: payload.jobType, name },
        ' Enqueued invoice job to BullMQ'
      );
      return job.id || name;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error(
        { err: errorMsg, jobType: payload.jobType, name },
        '❌ Failed to enqueue invoice job to BullMQ'
      );
      throw err;
    }
  }

  /**
   * Enqueue invoice generation for a confirmed order.
   * Deterministic job ID guarantees idempotency across duplicate triggers.
   */
  async queueInvoiceCreation(order: Order, options?: JobsOptions): Promise<string> {
    const jobId = `invoice_create_${order.id}_${order.orderNumber}`;

    return this.addJob(
      'invoice-create',
      {
        jobType: InvoiceJobType.CREATE_INVOICE,
        order,
        enqueuedAt: new Date().toISOString(),
      },
      {
        jobId,
        priority: JobPriority.HIGH,
        ...options,
      }
    );
  }

  /**
   * Enqueue PDF generation for an existing invoice.
   */
  async queueInvoicePdfGeneration(
    invoiceId: string,
    orderId: string,
    options?: JobsOptions
  ): Promise<string> {
    const jobId = `invoice_pdf_${invoiceId}`;

    return this.addJob(
      'invoice-generate-pdf',
      {
        jobType: InvoiceJobType.GENERATE_PDF,
        invoiceId,
        orderId,
        enqueuedAt: new Date().toISOString(),
      },
      {
        jobId,
        ...options,
      }
    );
  }

  /**
   * Enqueue PDF regeneration for an invoice (e.g. from Admin trigger).
   */
  async queueInvoicePdfRegeneration(
    invoiceId: string,
    options?: JobsOptions
  ): Promise<string> {
    const jobId = `invoice_regen_pdf_${invoiceId}_${Date.now()}`;

    return this.addJob(
      'invoice-regenerate-pdf',
      {
        jobType: InvoiceJobType.REGENERATE_PDF,
        invoiceId,
        enqueuedAt: new Date().toISOString(),
      },
      {
        jobId,
        priority: JobPriority.NORMAL,
        ...options,
      }
    );
  }
}

export const invoiceProducer = new InvoiceProducer();
