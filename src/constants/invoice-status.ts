export enum InvoiceStatus {
  DRAFT = 'DRAFT',
  PENDING_PDF = 'PENDING_PDF',
  ISSUED = 'ISSUED',
  PAID = 'PAID',
  VOID = 'VOID',
  CANCELLED = 'CANCELLED',
  REFUNDED = 'REFUNDED',
}

export enum CreditNoteStatus {
  ISSUED = 'ISSUED',
  APPLIED = 'APPLIED',
  VOID = 'VOID',
}
