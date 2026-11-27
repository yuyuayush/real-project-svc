import fs from 'fs';
import path from 'path';
import { ClientSession } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import {
  Order,
  IInvoice,
  ICreditNote,
  IInvoiceItemSnapshot,
  IInvoiceAddressSnapshot,
  ISellerSnapshot,
} from '../../types/index.js';
import { invoiceRepository } from '../../repositories/invoice.repository.js';
import { invoicePdfService } from './invoice-pdf.service.js';
import { InvoiceStatus, CreditNoteStatus, UserRole } from '../../constants/index.js';
import { NotFoundError, ForbiddenError } from '../../errors/app-error.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { invoiceProducer } from '../../infrastructure/queue/producers/invoice.producer.js';

export class InvoiceService {

  /**
   * Generates or returns an existing invoice for a paid order.
   * Two-phase architecture:
   * Phase 1: Concurrency-safe DB record creation with atomic sequence generation.
   * Phase 2: PDF generation and storage performed safely outside the DB transaction.
   */

  async generateInvoiceForOrder(
    order: Order,
    options?: { session?: ClientSession; asyncPdf?: boolean }
  ): Promise<IInvoice> {
    // 1. Idempotency check: Return existing invoice if already generated
    const existing = await invoiceRepository.findByOrderId(order.id, options?.session);
    if (existing) {
      // If PDF file is missing on disk or status is PENDING_PDF, safely regenerate PDF outside transaction
      if (
        (!existing.pdfPath || !fs.existsSync(existing.pdfPath)) &&
        !options?.session
      ) {
        try {
          const pdfResult = await invoicePdfService.generateInvoicePdf(existing);
          const updated = await invoiceRepository.updatePdfDetails(existing.id, {
            pdfPath: pdfResult.filePath,
            storageKey: pdfResult.storageKey,
            pdfUrl: `/api/v1/orders/${order.id}/invoice/download`,
            pdfGeneratedAt: new Date(),
            invoiceStatus: InvoiceStatus.ISSUED,
          });
          return updated || existing;
        } catch (err) {
          logger.warn({ err, invoiceId: existing.id }, 'Non-blocking error rendering missing PDF for existing invoice');
        }
      }
      return existing;
    }

    // 2. Prepare immutable seller details snapshot
    const sellerDetails: ISellerSnapshot = {
      companyName: env.SELLER_COMPANY_NAME,
      taxId: env.SELLER_TAX_ID,
      email: env.SELLER_EMAIL,
      phone: env.SELLER_PHONE,
      address: {
        line1: env.SELLER_ADDRESS_LINE1,
        line2: env.SELLER_ADDRESS_LINE2,
        city: env.SELLER_ADDRESS_CITY,
        state: env.SELLER_ADDRESS_STATE,
        postalCode: env.SELLER_ADDRESS_POSTAL_CODE,
        country: env.SELLER_ADDRESS_COUNTRY,
      },
    };

    // 3. Prepare immutable billing & shipping address snapshots
    const billingAddress: IInvoiceAddressSnapshot = {
      fullName: order.billingAddress?.fullName || order.customer?.name || 'Valued Customer',
      phone: order.billingAddress?.phone || order.customer?.phone || '',
      line1: order.billingAddress?.line1 || order.customer?.address?.line1 || 'N/A',
      line2: order.billingAddress?.line2 || order.customer?.address?.line2 || '',
      city: order.billingAddress?.city || order.customer?.address?.city || 'City',
      state: order.billingAddress?.state || order.customer?.address?.state || '',
      postalCode: order.billingAddress?.postalCode || order.customer?.address?.postalCode || '00000',
      country: order.billingAddress?.country || order.customer?.address?.country || 'US',
    };

    const shippingAddress: IInvoiceAddressSnapshot = {
      fullName: order.shippingAddress?.fullName || billingAddress.fullName,
      phone: order.shippingAddress?.phone || billingAddress.phone,
      line1: order.shippingAddress?.line1 || billingAddress.line1,
      line2: order.shippingAddress?.line2 || billingAddress.line2,
      city: order.shippingAddress?.city || billingAddress.city,
      state: order.shippingAddress?.state || billingAddress.state,
      postalCode: order.shippingAddress?.postalCode || billingAddress.postalCode,
      country: order.shippingAddress?.country || billingAddress.country,
    };

    // 4. Prepare immutable purchased items snapshot
    const items: IInvoiceItemSnapshot[] = (order.items || []).map((item) => {
      const uPrice = typeof item.unitPrice === 'number' ? item.unitPrice : item.price;
      const qty = typeof item.quantity === 'number' ? item.quantity : 1;
      const tPrice = typeof item.totalPrice === 'number' ? item.totalPrice : uPrice * qty;
      return {
        productId: item.productId || item.id,
        variantId: item.variantId,
        sku: item.sku || 'SKU-GENERAL',
        name: item.name,
        description: item.description,
        quantity: qty,
        unitPrice: uPrice,
        taxAmount: 0,
        discountAmount: 0,
        totalPrice: tPrice,
        image: item.image || item.imageUrl,
        variantSnapshot: item.variantSnapshot,
      };
    });

    // 5. Calculate integer minor financial totals
    const subtotal = order.subtotal ?? order.total;
    const discount = order.discount ?? 0;
    const shippingCharges = order.shipping ?? 0;
    const taxAmount = order.tax ?? 0;
    const totalAmount = order.total ?? (subtotal - discount + shippingCharges + taxAmount);
    const currency = (order.currency || 'USD').toUpperCase();
    const userId = order.userId || order.customer?.customerId || 'guest_user';

    // 6. Generate atomic unique invoice number (Phase 1)
    const invoiceNumber = await invoiceRepository.getNextSequence(
      env.INVOICE_PREFIX,
      new Date().getFullYear(),
      options?.session
    );

    const invoiceData: Partial<IInvoice> = {
      id: uuidv4(),
      invoiceNumber,
      orderId: order.id,
      orderNumber: order.orderNumber,
      userId,
      invoiceStatus: InvoiceStatus.PENDING_PDF,
      issuedAt: new Date(),
      paidAt: order.payment?.paidAt || new Date(),
      billingAddress,
      shippingAddress,
      sellerDetails,
      items,
      subtotal,
      discount,
      shippingCharges,
      taxAmount,
      totalAmount,
      currency,
      paymentMethod: order.payment?.paymentMethodType || 'card',
      paymentStatus: 'paid',
      stripePaymentIntentId: order.payment?.stripePaymentIntentId,
      stripeChargeId: order.payment?.stripeChargeId,
      notes: 'Thank you for your business.',
    };

    let createdInvoice: IInvoice;
    try {
      createdInvoice = await invoiceRepository.create(invoiceData, options?.session);
    } catch (err: unknown) {
      // Handle rare race condition where another worker created an invoice concurrently
      if ((err as { code?: number })?.code === 11000) {
        logger.warn({ orderId: order.id }, 'Concurrent invoice creation duplicate key detected, retrieving existing');
        const conflictExisting = await invoiceRepository.findByOrderId(order.id, options?.session);
        if (conflictExisting) return conflictExisting;
      }
      throw err;
    }

    // 7. Phase 2: PDF generation and storage safely outside Mongo transaction
    // If we are currently inside an active transaction, skip immediate PDF generation
    // and let the caller or on-demand download trigger PDF creation once transaction commits.
    if (!options?.session) {
      // If async PDF rendering via BullMQ is requested, enqueue background job
      if (options?.asyncPdf && env.NODE_ENV !== 'test') {
        try {
          await invoiceProducer.queueInvoicePdfGeneration(createdInvoice.id, order.id);
          logger.info(
            { invoiceId: createdInvoice.id, orderId: order.id },
            '📋 Offloaded invoice PDF generation to BullMQ invoice queue'
          );
          return createdInvoice;
        } catch (queueErr) {
          logger.warn(
            { queueErr, invoiceId: createdInvoice.id },
            '⚠️ Failed to enqueue PDF generation to BullMQ invoice queue. Falling back to synchronous generation.'
          );
        }
      }

      try {
        const pdfResult = await invoicePdfService.generateInvoicePdf(createdInvoice);
        const updated = await invoiceRepository.updatePdfDetails(createdInvoice.id, {
          pdfPath: pdfResult.filePath,
          storageKey: pdfResult.storageKey,
          pdfUrl: `/api/v1/orders/${order.id}/invoice/download`,
          pdfGeneratedAt: new Date(),
          invoiceStatus: InvoiceStatus.ISSUED,
        });
        if (updated) {
          createdInvoice = updated;
        }
      } catch (pdfErr) {
        logger.error(
          { pdfErr, invoiceNumber: createdInvoice.invoiceNumber, orderId: order.id },
          'Failed to render invoice PDF to disk. Invoice retained with PENDING_PDF status for retry.'
        );
      }
    }

    return createdInvoice;
  }

  /**
   * Retrieves an invoice by orderId with user permission verification (IDOR protection)
   */
  async getInvoiceByOrderId(
    orderId: string,
    requestingUser?: { id: string; role: string }
  ): Promise<IInvoice> {
    const invoice = await invoiceRepository.findByOrderId(orderId);
    if (!invoice) {
      throw new NotFoundError(`Invoice for order ${orderId} not found`);
    }

    this.checkAccess(invoice, requestingUser);
    return invoice;
  }

  /**
   * Retrieves an invoice by its internal id
   */
  async getInvoiceById(
    id: string,
    requestingUser?: { id: string; role: string }
  ): Promise<IInvoice> {
    const invoice = await invoiceRepository.findById(id);
    if (!invoice) {
      throw new NotFoundError(`Invoice with ID ${id} not found`);
    }

    this.checkAccess(invoice, requestingUser);
    return invoice;
  }

  /**
   * Streams PDF file for download, auto-generating PDF on the fly if needed
   */
  async streamInvoicePdf(
    orderId: string,
    requestingUser?: { id: string; role: string }
  ): Promise<{ stream: fs.ReadStream; fileName: string; fileSize: number }> {
    const invoice = await this.getInvoiceByOrderId(orderId, requestingUser);

    let filePath = invoice.pdfPath;
    let needsGeneration = !filePath || !fs.existsSync(filePath);

    if (needsGeneration) {
      const pdfResult = await invoicePdfService.generateInvoicePdf(invoice);
      await invoiceRepository.updatePdfDetails(invoice.id, {
        pdfPath: pdfResult.filePath,
        storageKey: pdfResult.storageKey,
        pdfUrl: `/api/v1/orders/${orderId}/invoice/download`,
        pdfGeneratedAt: new Date(),
        invoiceStatus: InvoiceStatus.ISSUED,
      });
      filePath = pdfResult.filePath;
    }

    const stats = fs.statSync(filePath!);
    const stream = invoicePdfService.createReadStream(filePath!);
    const fileName = `invoice-${invoice.invoiceNumber}.pdf`;

    return {
      stream,
      fileName,
      fileSize: stats.size,
    };
  }

  /**
   * Enqueues full invoice generation for an order via BullMQ background queue.
   */
  async queueInvoiceGeneration(order: Order): Promise<string> {
    return invoiceProducer.queueInvoiceCreation(order);
  }

  /**
   * Admin: Force regeneration of invoice PDF (supports synchronous execution or async via BullMQ)
   */
  async regeneratePdf(invoiceId: string, options?: { async?: false }): Promise<IInvoice>;
  async regeneratePdf(invoiceId: string, options: { async: true }): Promise<{ queued: boolean; jobId: string } | IInvoice>;
  async regeneratePdf(invoiceId: string, options: { async?: boolean }): Promise<IInvoice | { queued: boolean; jobId: string }>;

  
  async regeneratePdf(
    invoiceId: string,
    options?: { async?: boolean }
  ): Promise<IInvoice | { queued: boolean; jobId: string }> {
    if (options?.async) {
      try {
        const jobId = await invoiceProducer.queueInvoicePdfRegeneration(invoiceId);
        logger.info({ invoiceId, jobId }, ' Enqueued invoice PDF regeneration to BullMQ');
        return { queued: true, jobId };
      } catch (err) {
        logger.warn(
          { invoiceId, err },
          '⚠️ Failed to enqueue PDF regeneration to BullMQ. Falling back to synchronous regeneration.'
        );
      }
    }

    const invoice = await invoiceRepository.findById(invoiceId);
    if (!invoice) {
      throw new NotFoundError(`Invoice ${invoiceId} not found`);
    }

    const pdfResult = await invoicePdfService.generateInvoicePdf(invoice);
    const updated = await invoiceRepository.updatePdfDetails(invoice.id, {
      pdfPath: pdfResult.filePath,
      storageKey: pdfResult.storageKey,
      pdfUrl: `/api/v1/orders/${invoice.orderId}/invoice/download`,
      pdfGeneratedAt: new Date(),
      invoiceStatus: InvoiceStatus.ISSUED,
    });

    if (!updated) {
      throw new Error(`Failed to update invoice ${invoiceId} with regenerated PDF details`);
    }

    return updated;
  }

  /**
   * Generates Credit Note when an order is refunded
   */

  async generateCreditNoteForRefund(data: {
    orderId: string;
    orderNumber?: string;
    userId?: string;
    refundId?: string;
    refundAmount: number;
    currency?: string;
    reason?: string;
    session?: ClientSession;
  }): Promise<ICreditNote | null> {
    const invoice = await invoiceRepository.findByOrderId(data.orderId, data.session);
    const creditNoteNumber = await invoiceRepository.getNextCreditNoteSequence(
      env.CREDIT_NOTE_PREFIX,
      new Date().getFullYear(),
      data.session
    );

    const creditNoteData: Partial<ICreditNote> = {
      id: uuidv4(),
      creditNoteNumber,
      invoiceId: invoice?.id || `inv_ref_${data.orderId}`,
      invoiceNumber: invoice?.invoiceNumber || 'N/A',
      orderId: data.orderId,
      orderNumber: data.orderNumber || invoice?.orderNumber,
      userId: data.userId || invoice?.userId || 'guest_user',
      amount: data.refundAmount,
      currency: (data.currency || invoice?.currency || 'USD').toUpperCase(),
      reason: data.reason || 'Customer refund',
      stripeRefundId: data.refundId,
      issuedAt: new Date(),
      status: CreditNoteStatus.ISSUED,
    };

    const createdCreditNote = await invoiceRepository.createCreditNote(creditNoteData, data.session);

    // If invoice exists, update its status to REFUNDED
    if (invoice) {
      await invoiceRepository.updateStatus(invoice.id, InvoiceStatus.REFUNDED, undefined, data.session);
    }

    // Phase 2: PDF generation safely outside transaction
    if (!data.session) {
      try {
        await invoicePdfService.generateCreditNotePdf(createdCreditNote);
      } catch (err) {
        logger.warn({ err, creditNoteNumber }, 'Non-blocking error generating credit note PDF');
      }
    }

    return createdCreditNote;
  }

  /**
   * Admin: List all invoices with pagination and filters
   */
  async listAllInvoices(
    filters: { status?: string; search?: string; startDate?: Date; endDate?: Date } = {},
    limit: number = 50,
    skip: number = 0
  ) {
    return invoiceRepository.listAll(filters, limit, skip);
  }

  /**
   * Customer: List user's own invoices
   */
  async listUserInvoices(userId: string, limit: number = 50, skip: number = 0) {
    return invoiceRepository.listByUser(userId, limit, skip);
  }

  /**
   * IDOR Access Protection Check:
   * Admins can access any invoice; regular users can only access their own.
   */
  private checkAccess(
    invoice: IInvoice,
    requestingUser?: { id: string; role: string }
  ): void {
    if (!requestingUser) return; // Allow internal system calls where user is undefined

    const isAdmin = requestingUser.role === UserRole.ADMIN || requestingUser.role === 'admin';
    if (!isAdmin && invoice.userId !== requestingUser.id) {
      throw new ForbiddenError('You do not have permission to view or download this invoice');
    }
  }
}

export const invoiceService = new InvoiceService();
