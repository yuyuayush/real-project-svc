import { Job, UnrecoverableError } from 'bullmq';
import {
  InvoiceJobPayload,
  InvoiceJobResult,
  InvoiceJobType,
} from '../types/queue.types.js';
import { invoiceService } from '../../../services/invoice/invoice.service.js';
import { invoicePdfService } from '../../../services/invoice/invoice-pdf.service.js';
import { invoiceRepository } from '../../../repositories/invoice.repository.js';
import { InvoiceStatus } from '../../../constants/invoice-status.js';
import { logger } from '../../../config/logger.js';

/**
 * BullMQ processor for processing background invoice and PDF jobs.
 */
export async function processInvoiceJob(
  job: Job<InvoiceJobPayload, InvoiceJobResult>
): Promise<InvoiceJobResult> {
  const { data, id, attemptsMade } = job;
  const startTime = Date.now();

  logger.info(
    {
      jobId: id,
      jobType: data.jobType,
      attempt: attemptsMade + 1,
    },
    '⚙️ Processing invoice background job'
  );

  try {
    switch (data.jobType) {
      case InvoiceJobType.CREATE_INVOICE: {
        const { order } = data;
        if (!order || !order.id) {
          throw new UnrecoverableError('Permanent failure: Missing order payload for invoice creation');
        }

        const invoice = await invoiceService.generateInvoiceForOrder(order);
        const durationMs = Date.now() - startTime;

        logger.info(
          {
            jobId: id,
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoiceNumber,
            durationMs,
          },
          '✅ Invoice created successfully by background worker'
        );

        return {
          success: true,
          invoiceId: invoice.id,
          invoiceNumber: invoice.invoiceNumber,
          pdfPath: invoice.pdfPath,
          jobType: data.jobType,
          generatedAt: new Date(),
        };
      }

      case InvoiceJobType.GENERATE_PDF: {
        const { invoiceId } = data;
        if (!invoiceId) {
          throw new UnrecoverableError('Permanent failure: Missing invoiceId for PDF generation');
        }

        const invoice = await invoiceRepository.findById(invoiceId);
        if (!invoice) {
          throw new UnrecoverableError(`Permanent failure: Invoice with ID ${invoiceId} not found`);
        }

        const pdfResult = await invoicePdfService.generateInvoicePdf(invoice);
        const updated = await invoiceRepository.updatePdfDetails(invoice.id, {
          pdfPath: pdfResult.filePath,
          storageKey: pdfResult.storageKey,
          pdfUrl: `/api/v1/orders/${invoice.orderId}/invoice/download`,
          pdfGeneratedAt: new Date(),
          invoiceStatus: InvoiceStatus.ISSUED,
        });

        const durationMs = Date.now() - startTime;

        logger.info(
          {
            jobId: id,
            invoiceId,
            pdfPath: pdfResult.filePath,
            durationMs,
          },
          '✅ Invoice PDF generated successfully by background worker'
        );

        return {
          success: true,
          invoiceId,
          invoiceNumber: invoice.invoiceNumber,
          pdfPath: pdfResult.filePath,
          jobType: data.jobType,
          generatedAt: new Date(),
        };
      }

      case InvoiceJobType.REGENERATE_PDF: {
        const { invoiceId } = data;
        if (!invoiceId) {
          throw new UnrecoverableError('Permanent failure: Missing invoiceId for PDF regeneration');
        }

        const updated = await invoiceService.regeneratePdf(invoiceId, { async: false });
        const durationMs = Date.now() - startTime;

        logger.info(
          {
            jobId: id,
            invoiceId,
            pdfPath: updated.pdfPath,
            durationMs,
          },
          '✅ Invoice PDF regenerated successfully by background worker'
        );

        return {
          success: true,
          invoiceId,
          invoiceNumber: updated.invoiceNumber,
          pdfPath: updated.pdfPath,
          jobType: data.jobType,
          generatedAt: new Date(),
        };
      }

      default: {
        const exhaustiveCheck: never = data;
        throw new UnrecoverableError(`Unknown invoice job type: ${(exhaustiveCheck as any)?.jobType}`);
      }
    }
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const durationMs = Date.now() - startTime;

    logger.warn(
      {
        jobId: id,
        durationMs,
        error: errorMsg,
      },
      '⚠️ Invoice job execution attempt failed'
    );

    if (err instanceof UnrecoverableError) {
      throw err;
    }

    throw new Error(`Invoice processing failed: ${errorMsg}`);
  }
}
