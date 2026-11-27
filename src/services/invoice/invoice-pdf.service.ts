import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import PDFDocument from 'pdfkit';
import { IInvoice, ICreditNote } from '../../types/index.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';

export interface GeneratedPdfResult {
  filePath: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  storageKey: string;
}

export class InvoicePdfService {
  private storageDir: string;

  constructor() {
    this.storageDir = path.resolve(process.cwd(), env.INVOICE_STORAGE_DIR);
    if (!fs.existsSync(this.storageDir)) {
      fs.mkdirSync(this.storageDir, { recursive: true });
    }
  }

  private formatCurrency(minorUnits: number, currency: string = 'USD'): string {
    const majorUnits = (minorUnits / 100).toFixed(2);
    const curr = (currency || 'USD').toUpperCase();
    if (curr === 'USD') return `$${majorUnits}`;
    if (curr === 'EUR') return `€${majorUnits}`;
    if (curr === 'GBP') return `£${majorUnits}`;
    if (curr === 'INR') return `₹${majorUnits}`;
    return `${curr} ${majorUnits}`;
  }

  private formatDate(date?: Date | string | null): string {
    if (!date) return 'N/A';
    const d = new Date(date);
    return d.toISOString().split('T')[0];
  }

  /**
   * Generates a multi-page, professional PDF invoice and writes it to disk.
   */
  async generateInvoicePdf(invoice: IInvoice): Promise<GeneratedPdfResult> {
    const fileName = `${invoice.invoiceNumber}.pdf`;
    const filePath = path.join(this.storageDir, fileName);
    const storageKey = `invoices/${fileName}`;

    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({
          size: 'A4',
          margin: 45,
          bufferPages: true,
        });

        const writeStream = fs.createWriteStream(filePath);
        const hash = crypto.createHash('sha256');

        doc.pipe(writeStream);

        // Header Section
        const primaryColor = '#1E293B';
        const secondaryColor = '#64748B';
        const accentColor = '#2563EB';
        const borderColor = '#E2E8F0';

        // Seller details (Left)
        doc.fillColor(primaryColor).fontSize(18).font('Helvetica-Bold').text(invoice.sellerDetails.companyName, 45, 45);
        doc.fontSize(9).font('Helvetica').fillColor(secondaryColor);
        doc.text(invoice.sellerDetails.address.line1);
        if (invoice.sellerDetails.address.line2) {
          doc.text(invoice.sellerDetails.address.line2);
        }
        doc.text(
          `${invoice.sellerDetails.address.city}, ${invoice.sellerDetails.address.state || ''} ${invoice.sellerDetails.address.postalCode}, ${invoice.sellerDetails.address.country}`
        );
        if (invoice.sellerDetails.taxId) {
          doc.text(`Tax ID: ${invoice.sellerDetails.taxId}`);
        }
        doc.text(`Email: ${invoice.sellerDetails.email}`);
        if (invoice.sellerDetails.phone) {
          doc.text(`Phone: ${invoice.sellerDetails.phone}`);
        }

        // Invoice Meta Details (Right)
        const rightColX = 360;
        doc.fillColor(accentColor).fontSize(20).font('Helvetica-Bold').text('INVOICE', rightColX, 45, { align: 'right' });
        doc.fontSize(10).font('Helvetica').fillColor(primaryColor);
        doc.text(`Invoice No: ${invoice.invoiceNumber}`, rightColX, 75, { align: 'right' });
        if (invoice.orderNumber) {
          doc.text(`Order No: ${invoice.orderNumber}`, rightColX, 90, { align: 'right' });
        }
        doc.text(`Date: ${this.formatDate(invoice.issuedAt)}`, rightColX, 105, { align: 'right' });
        doc.text(`Status: ${invoice.invoiceStatus}`, rightColX, 120, { align: 'right' });

        // Divider
        doc.moveTo(45, 145).lineTo(550, 145).strokeColor(borderColor).stroke();

        // Customer & Shipping Info
        let currentY = 160;
        doc.fillColor(primaryColor).fontSize(10).font('Helvetica-Bold').text('BILL TO:', 45, currentY);
        doc.text('SHIP TO:', 300, currentY);

        currentY += 15;
        doc.font('Helvetica').fontSize(9).fillColor(secondaryColor);
        
        // Billing
        doc.text(invoice.billingAddress.fullName, 45, currentY);
        doc.text(invoice.billingAddress.line1, 45, currentY + 12);
        if (invoice.billingAddress.line2) {
          doc.text(invoice.billingAddress.line2, 45, currentY + 24);
        }
        doc.text(
          `${invoice.billingAddress.city}, ${invoice.billingAddress.state || ''} ${invoice.billingAddress.postalCode}, ${invoice.billingAddress.country}`,
          45,
          invoice.billingAddress.line2 ? currentY + 36 : currentY + 24
        );

        // Shipping
        doc.text(invoice.shippingAddress.fullName, 300, currentY);
        doc.text(invoice.shippingAddress.line1, 300, currentY + 12);
        if (invoice.shippingAddress.line2) {
          doc.text(invoice.shippingAddress.line2, 300, currentY + 24);
        }
        doc.text(
          `${invoice.shippingAddress.city}, ${invoice.shippingAddress.state || ''} ${invoice.shippingAddress.postalCode}, ${invoice.shippingAddress.country}`,
          300,
          invoice.shippingAddress.line2 ? currentY + 36 : currentY + 24
        );

        currentY += 55;

        // Table Header
        const renderTableHeader = (y: number) => {
          doc.rect(45, y, 505, 22).fill('#F1F5F9');
          doc.fillColor(primaryColor).font('Helvetica-Bold').fontSize(9);
          doc.text('Item Description', 55, y + 6, { width: 220 });
          doc.text('SKU', 280, y + 6, { width: 60 });
          doc.text('Qty', 345, y + 6, { width: 35, align: 'right' });
          doc.text('Unit Price', 385, y + 6, { width: 75, align: 'right' });
          doc.text('Total', 465, y + 6, { width: 80, align: 'right' });
        };

        renderTableHeader(currentY);
        currentY += 26;

        // Table Items
        doc.font('Helvetica').fontSize(9);

        const checkPageOverflow = (neededHeight: number) => {
          if (currentY + neededHeight > 730) {
            doc.addPage();
            currentY = 45;
            renderTableHeader(currentY);
            currentY += 26;
            doc.font('Helvetica').fontSize(9);
          }
        };

        for (const item of invoice.items) {
          checkPageOverflow(24);

          doc.fillColor(primaryColor);
          const itemName = item.name.length > 40 ? item.name.substring(0, 37) + '...' : item.name;
          doc.text(itemName, 55, currentY + 4, { width: 220 });
          doc.fillColor(secondaryColor);
          doc.text(item.sku || 'N/A', 280, currentY + 4, { width: 60 });
          doc.fillColor(primaryColor);
          doc.text(String(item.quantity), 345, currentY + 4, { width: 35, align: 'right' });
          doc.text(this.formatCurrency(item.unitPrice, invoice.currency), 385, currentY + 4, { width: 75, align: 'right' });
          doc.text(this.formatCurrency(item.totalPrice, invoice.currency), 465, currentY + 4, { width: 80, align: 'right' });

          doc.moveTo(45, currentY + 20).lineTo(550, currentY + 20).strokeColor('#F1F5F9').stroke();
          currentY += 22;
        }

        // Summary Section
        checkPageOverflow(120);
        currentY += 10;

        const summaryLabelX = 350;
        const summaryValueX = 465;
        const summaryWidth = 80;

        doc.font('Helvetica').fontSize(9).fillColor(secondaryColor);
        doc.text('Subtotal:', summaryLabelX, currentY, { align: 'right', width: 110 });
        doc.fillColor(primaryColor).text(this.formatCurrency(invoice.subtotal, invoice.currency), summaryValueX, currentY, { align: 'right', width: summaryWidth });
        currentY += 15;

        if (invoice.discount > 0) {
          doc.fillColor(secondaryColor).text('Discount:', summaryLabelX, currentY, { align: 'right', width: 110 });
          doc.fillColor('#16A34A').text(`-${this.formatCurrency(invoice.discount, invoice.currency)}`, summaryValueX, currentY, { align: 'right', width: summaryWidth });
          currentY += 15;
        }

        if (invoice.shippingCharges > 0) {
          doc.fillColor(secondaryColor).text('Shipping Charges:', summaryLabelX, currentY, { align: 'right', width: 110 });
          doc.fillColor(primaryColor).text(this.formatCurrency(invoice.shippingCharges, invoice.currency), summaryValueX, currentY, { align: 'right', width: summaryWidth });
          currentY += 15;
        }

        if (invoice.taxAmount > 0) {
          doc.fillColor(secondaryColor).text('Estimated Tax:', summaryLabelX, currentY, { align: 'right', width: 110 });
          doc.fillColor(primaryColor).text(this.formatCurrency(invoice.taxAmount, invoice.currency), summaryValueX, currentY, { align: 'right', width: summaryWidth });
          currentY += 15;
        }

        // Total
        doc.moveTo(summaryLabelX, currentY + 2).lineTo(550, currentY + 2).strokeColor(borderColor).stroke();
        currentY += 6;

        doc.font('Helvetica-Bold').fontSize(11).fillColor(primaryColor);
        doc.text('Total Amount:', summaryLabelX, currentY, { align: 'right', width: 110 });
        doc.fillColor(accentColor).text(this.formatCurrency(invoice.totalAmount, invoice.currency), summaryValueX, currentY, { align: 'right', width: summaryWidth });
        currentY += 25;

        // Payment Details Footer Box
        checkPageOverflow(80);
        doc.rect(45, currentY, 505, 45).fill('#F8FAFC');
        doc.fillColor(secondaryColor).font('Helvetica').fontSize(8);
        doc.text(`Payment Method: ${invoice.paymentMethod || 'Credit / Debit Card'}`, 55, currentY + 8);
        doc.text(`Payment Status: ${invoice.paymentStatus.toUpperCase()}`, 55, currentY + 20);
        if (invoice.stripeChargeId || invoice.stripePaymentIntentId) {
          doc.text(`Transaction Reference: ${invoice.stripeChargeId || invoice.stripePaymentIntentId}`, 55, currentY + 32);
        }

        doc.text('Thank you for choosing us!', 350, currentY + 16, { align: 'right', width: 190 });

        // Multi-page numbers footer
        const pages = doc.bufferedPageRange();
        for (let i = 0; i < pages.count; i++) {
          doc.switchToPage(i);
          doc.fontSize(8).fillColor(secondaryColor);
          doc.text(
            `Page ${i + 1} of ${pages.count} • ${invoice.invoiceNumber}`,
            45,
            800,
            { align: 'center', width: 505 }
          );
        }

        // Finalize document
        doc.end();

        writeStream.on('finish', () => {
          try {
            const stats = fs.statSync(filePath);
            const fileBuffer = fs.readFileSync(filePath);
            hash.update(fileBuffer);
            const sha256 = hash.digest('hex');

            resolve({
              filePath,
              fileName,
              fileSize: stats.size,
              sha256,
              storageKey,
            });
          } catch (err) {
            reject(err);
          }
        });

        writeStream.on('error', (err) => {
          reject(err);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Generates Credit Note PDF for refunded orders
   */
  async generateCreditNotePdf(creditNote: ICreditNote): Promise<GeneratedPdfResult> {
    const fileName = `${creditNote.creditNoteNumber}.pdf`;
    const filePath = path.join(this.storageDir, fileName);
    const storageKey = `credit_notes/${fileName}`;

    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({
          size: 'A4',
          margin: 45,
          bufferPages: true,
        });

        const writeStream = fs.createWriteStream(filePath);
        const hash = crypto.createHash('sha256');

        doc.pipe(writeStream);

        const primaryColor = '#1E293B';
        const secondaryColor = '#64748B';
        const accentColor = '#DC2626'; // Red accent for credit note
        const borderColor = '#E2E8F0';

        doc.fillColor(accentColor).fontSize(20).font('Helvetica-Bold').text('CREDIT NOTE', 45, 45);
        doc.fontSize(10).font('Helvetica').fillColor(primaryColor);
        doc.text(`Credit Note No: ${creditNote.creditNoteNumber}`, 45, 75);
        doc.text(`Original Invoice No: ${creditNote.invoiceNumber}`, 45, 90);
        if (creditNote.orderNumber) {
          doc.text(`Order No: ${creditNote.orderNumber}`, 45, 105);
        }
        doc.text(`Issued Date: ${this.formatDate(creditNote.issuedAt)}`, 45, 120);

        doc.moveTo(45, 145).lineTo(550, 145).strokeColor(borderColor).stroke();

        let currentY = 170;
        doc.fontSize(10).font('Helvetica-Bold').fillColor(primaryColor).text('REFUND SUMMARY', 45, currentY);
        currentY += 20;

        doc.rect(45, currentY, 505, 60).fill('#FEF2F2');
        doc.fillColor(primaryColor).font('Helvetica').fontSize(10);
        doc.text(`Refund Amount: ${this.formatCurrency(creditNote.amount, creditNote.currency)}`, 55, currentY + 12);
        doc.text(`Reason: ${creditNote.reason || 'Customer Refund'}`, 55, currentY + 28);
        if (creditNote.stripeRefundId) {
          doc.text(`Stripe Refund ID: ${creditNote.stripeRefundId}`, 55, currentY + 44);
        }

        const pages = doc.bufferedPageRange();
        for (let i = 0; i < pages.count; i++) {
          doc.switchToPage(i);
          doc.fontSize(8).fillColor(secondaryColor);
          doc.text(`Page ${i + 1} of ${pages.count} • ${creditNote.creditNoteNumber}`, 45, 800, { align: 'center', width: 505 });
        }

        doc.end();

        writeStream.on('finish', () => {
          try {
            const stats = fs.statSync(filePath);
            const fileBuffer = fs.readFileSync(filePath);
            hash.update(fileBuffer);
            const sha256 = hash.digest('hex');

            resolve({
              filePath,
              fileName,
              fileSize: stats.size,
              sha256,
              storageKey,
            });
          } catch (err) {
            reject(err);
          }
        });

        writeStream.on('error', (err) => {
          reject(err);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  getFilePath(fileName: string): string {
    return path.join(this.storageDir, fileName);
  }

  fileExists(fileName: string): boolean {
    return fs.existsSync(this.getFilePath(fileName));
  }

  createReadStream(filePath: string): fs.ReadStream {
    return fs.createReadStream(filePath);
  }
}

export const invoicePdfService = new InvoicePdfService();
