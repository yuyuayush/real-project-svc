import mongoose, { ClientSession } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { IInvoice, ICreditNote } from '../types/index.js';
import { InvoiceModel } from '../models/invoice.schema.js';
import { CreditNoteModel } from '../models/credit-note.schema.js';
import { InvoiceSequenceModel } from '../models/invoice-sequence.schema.js';
import { InvoiceStatus, CreditNoteStatus } from '../constants/index.js';
import { env } from '../config/env.js';

export class InvoiceRepository {
  /**
   * Concurrency-safe atomic invoice number generator
   * Formats as {PREFIX}-{YYYY}-{000001}
   */
  async getNextSequence(
    prefix: string = env.INVOICE_PREFIX,
    year: number = new Date().getFullYear(),
    session?: ClientSession
  ): Promise<string> {
    if (mongoose.connection.readyState === 0) {
      return `${prefix}-${year}-000001`;
    }
    const key = `${prefix.toLowerCase()}_${year}`;
    const doc = await InvoiceSequenceModel.findOneAndUpdate(
      { key },
      { $inc: { seq: 1 } },
      { upsert: true, new: true, setDefaultsOnInsert: true, session }
    );
    const seqPadded = String(doc.seq).padStart(6, '0');
    return `${prefix}-${year}-${seqPadded}`;
  }

  /**
   * Concurrency-safe atomic credit note number generator
   * Formats as {PREFIX}-{YYYY}-{000001}
   */
  async getNextCreditNoteSequence(
    prefix: string = env.CREDIT_NOTE_PREFIX,
    year: number = new Date().getFullYear(),
    session?: ClientSession
  ): Promise<string> {
    if (mongoose.connection.readyState === 0) {
      return `${prefix}-${year}-000001`;
    }
    const key = `${prefix.toLowerCase()}_${year}`;
    const doc = await InvoiceSequenceModel.findOneAndUpdate(
      { key },
      { $inc: { seq: 1 } },
      { upsert: true, new: true, setDefaultsOnInsert: true, session }
    );
    const seqPadded = String(doc.seq).padStart(6, '0');
    return `${prefix}-${year}-${seqPadded}`;
  }

  /**
   * Create new invoice document
   */
  async create(invoice: Partial<IInvoice>, session?: ClientSession): Promise<IInvoice> {
    const id = invoice.id || uuidv4();
    const invoiceToCreate = {
      ...invoice,
      id,
      invoiceStatus: invoice.invoiceStatus || InvoiceStatus.ISSUED,
      issuedAt: invoice.issuedAt || new Date(),
    };

    if (mongoose.connection.readyState === 0) {
      return invoiceToCreate as unknown as IInvoice;
    }

    if (session) {
      const [created] = await InvoiceModel.create([invoiceToCreate], { session });
      return created.toJSON() as unknown as IInvoice;
    }

    const created = await InvoiceModel.create(invoiceToCreate);
    return created.toJSON() as unknown as IInvoice;
  }

  async findById(id: string, session?: ClientSession): Promise<IInvoice | null> {
    if (mongoose.connection.readyState === 0) return null;
    const doc = await InvoiceModel.findOne({ id }, null, session ? { session } : {}).lean();
    return doc ? (doc as unknown as IInvoice) : null;
  }

  async findByInvoiceNumber(invoiceNumber: string, session?: ClientSession): Promise<IInvoice | null> {
    if (mongoose.connection.readyState === 0) return null;
    const doc = await InvoiceModel.findOne({ invoiceNumber }, null, session ? { session } : {}).lean();
    return doc ? (doc as unknown as IInvoice) : null;
  }

  async findByOrderId(orderId: string, session?: ClientSession): Promise<IInvoice | null> {
    if (mongoose.connection.readyState === 0) return null;
    const doc = await InvoiceModel.findOne({ orderId }, null, session ? { session } : {}).lean();
    return doc ? (doc as unknown as IInvoice) : null;
  }

  async findByPaymentIntentId(stripePaymentIntentId: string, session?: ClientSession): Promise<IInvoice | null> {
    if (mongoose.connection.readyState === 0) return null;
    const doc = await InvoiceModel.findOne({ stripePaymentIntentId }, null, session ? { session } : {}).lean();
    return doc ? (doc as unknown as IInvoice) : null;
  }

  async listByUser(
    userId: string,
    limit: number = 50,
    skip: number = 0
  ): Promise<{ invoices: IInvoice[]; total: number }> {
    const [invoices, total] = await Promise.all([
      InvoiceModel.find({ userId })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      InvoiceModel.countDocuments({ userId }),
    ]);

    return {
      invoices: invoices as unknown as IInvoice[],
      total,
    };
  }

  async listAll(
    filters: { status?: string; search?: string; startDate?: Date; endDate?: Date } = {},
    limit: number = 50,
    skip: number = 0
  ): Promise<{ invoices: IInvoice[]; total: number }> {
    const query: Record<string, unknown> = {};

    if (filters.status) {
      query.invoiceStatus = filters.status;
    }

    if (filters.search) {
      const regex = new RegExp(filters.search, 'i');
      query.$or = [
        { invoiceNumber: regex },
        { orderNumber: regex },
        { 'billingAddress.fullName': regex },
        { 'sellerDetails.companyName': regex },
      ];
    }

    if (filters.startDate || filters.endDate) {
      const dateQuery: Record<string, unknown> = {};
      if (filters.startDate) dateQuery.$gte = filters.startDate;
      if (filters.endDate) dateQuery.$lte = filters.endDate;
      query.issuedAt = dateQuery;
    }

    const [invoices, total] = await Promise.all([
      InvoiceModel.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      InvoiceModel.countDocuments(query),
    ]);

    return {
      invoices: invoices as unknown as IInvoice[],
      total,
    };
  }

  async updateStatus(
    id: string,
    status: InvoiceStatus,
    updates?: Partial<IInvoice>,
    session?: ClientSession
  ): Promise<IInvoice | null> {
    const updateDoc: Record<string, unknown> = {
      ...updates,
      invoiceStatus: status,
    };
    const doc = await InvoiceModel.findOneAndUpdate(
      { id },
      { $set: updateDoc },
      { new: true, session }
    ).lean();

    return doc ? (doc as unknown as IInvoice) : null;
  }

  async updatePdfDetails(
    id: string,
    pdfDetails: {
      pdfUrl?: string;
      pdfPath?: string;
      storageKey?: string;
      pdfGeneratedAt?: Date;
      invoiceStatus?: InvoiceStatus;
    },
    session?: ClientSession
  ): Promise<IInvoice | null> {
    const doc = await InvoiceModel.findOneAndUpdate(
      { id },
      { $set: pdfDetails },
      { new: true, session }
    ).lean();

    return doc ? (doc as unknown as IInvoice) : null;
  }

  /**
   * Credit Note Operations
   */
  async createCreditNote(creditNote: Partial<ICreditNote>, session?: ClientSession): Promise<ICreditNote> {
    const id = creditNote.id || uuidv4();
    const creditNoteToCreate = {
      ...creditNote,
      id,
      status: creditNote.status || CreditNoteStatus.ISSUED,
      issuedAt: creditNote.issuedAt || new Date(),
    };

    if (session) {
      const [created] = await CreditNoteModel.create([creditNoteToCreate], { session });
      return created.toJSON() as unknown as ICreditNote;
    }

    const created = await CreditNoteModel.create(creditNoteToCreate);
    return created.toJSON() as unknown as ICreditNote;
  }

  async findCreditNotesByInvoiceId(invoiceId: string): Promise<ICreditNote[]> {
    const docs = await CreditNoteModel.find({ invoiceId }).sort({ createdAt: -1 }).lean();
    return docs as unknown as ICreditNote[];
  }

  async findCreditNotesByOrderId(orderId: string): Promise<ICreditNote[]> {
    const docs = await CreditNoteModel.find({ orderId }).sort({ createdAt: -1 }).lean();
    return docs as unknown as ICreditNote[];
  }

  async findByCreditNoteNumber(creditNoteNumber: string): Promise<ICreditNote | null> {
    const doc = await CreditNoteModel.findOne({ creditNoteNumber }).lean();
    return doc ? (doc as unknown as ICreditNote) : null;
  }
}

export const invoiceRepository = new InvoiceRepository();
