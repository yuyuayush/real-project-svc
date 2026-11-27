import { InvoiceStatus, CreditNoteStatus } from '../constants/invoice-status.js';

export interface IInvoiceItemSnapshot {
  productId: string;
  variantId?: string;
  sku?: string;
  name: string;
  description?: string;
  quantity: number;
  unitPrice: number; // minor units (e.g. cents/paise)
  taxAmount: number; // minor units
  discountAmount: number; // minor units
  totalPrice: number; // minor units
  image?: string;
  variantSnapshot?: Record<string, unknown>;
}

export interface IInvoiceAddressSnapshot {
  fullName: string;
  phone?: string;
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode: string;
  country: string;
}

export interface ISellerSnapshot {
  companyName: string;
  taxId?: string;
  email: string;
  phone?: string;
  address: {
    line1: string;
    line2?: string;
    city: string;
    state?: string;
    postalCode: string;
    country: string;
  };
}

export interface IInvoice {
  id: string;
  invoiceNumber: string;
  orderId: string;
  orderNumber?: string;
  userId: string;
  invoiceStatus: InvoiceStatus;
  issuedAt: Date;
  paidAt?: Date;
  dueDate?: Date;
  billingAddress: IInvoiceAddressSnapshot;
  shippingAddress: IInvoiceAddressSnapshot;
  sellerDetails: ISellerSnapshot;
  items: IInvoiceItemSnapshot[];
  subtotal: number;
  discount: number;
  shippingCharges: number;
  taxAmount: number;
  totalAmount: number;
  currency: string;
  paymentMethod?: string;
  paymentStatus: string;
  stripePaymentIntentId?: string;
  stripeChargeId?: string;
  pdfUrl?: string;
  pdfPath?: string;
  storageKey?: string;
  pdfGeneratedAt?: Date;
  notes?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ICreditNote {
  id: string;
  creditNoteNumber: string;
  invoiceId: string;
  invoiceNumber: string;
  orderId: string;
  orderNumber?: string;
  userId: string;
  amount: number;
  currency: string;
  reason?: string;
  stripeRefundId?: string;
  issuedAt: Date;
  status: CreditNoteStatus;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface CreateInvoiceDTO {
  orderId: string;
  userId?: string;
  session?: unknown;
}
