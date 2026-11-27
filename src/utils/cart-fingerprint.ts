import crypto from 'crypto';

export interface CartItemFingerprintInput {
  productId: string;
  variantId?: string | null;
  quantity: number;
  unitPrice: number; // in minor units (e.g. cents)
}

export interface CartFingerprintParams {
  items: CartItemFingerprintInput[];
  currency: string;
  subtotal: number; // in minor units
  discount?: number; // in minor units
  couponCode?: string | null;
  shippingMethod?: string | null;
  shippingAmount: number; // in minor units
  taxAmount: number; // in minor units
  finalAmount: number; // in minor units
}

/**
 * Normalizes cart and pricing data and generates a deterministic SHA-256 hash.
 * 
 * Rules:
 * 1. Items are sorted deterministically by productId (asc) then variantId (asc).
 * 2. All monetary amounts are integers in minor currency units (cents).
 * 3. Text fields (currency, couponCode, shippingMethod) are normalized.
 * 4. Excludes volatile fields (timestamps, random IDs, UI metadata).
 */
export function generateCartFingerprint(params: CartFingerprintParams): string {
  // 1. Sort cart items deterministically
  const sortedItems = [...params.items]
    .map((item) => ({
      productId: String(item.productId).trim(),
      variantId: item.variantId ? String(item.variantId).trim() : null,
      quantity: Math.max(1, Math.floor(Number(item.quantity) || 1)),
      unitPrice: Math.round(Number(item.unitPrice) || 0),
    }))
    .sort((a, b) => {
      const cmp = a.productId.localeCompare(b.productId);
      if (cmp !== 0) return cmp;
      return (a.variantId || '').localeCompare(b.variantId || '');
    });

  // 2. Canonical payload with normalized fields
  const canonicalData = {
    items: sortedItems,
    currency: String(params.currency || 'USD').trim().toUpperCase(),
    subtotal: Math.round(Number(params.subtotal) || 0),
    discount: Math.round(Number(params.discount) || 0),
    couponCode: params.couponCode ? String(params.couponCode).trim().toUpperCase() : null,
    shippingMethod: params.shippingMethod ? String(params.shippingMethod).trim().toLowerCase() : 'standard',
    shippingAmount: Math.round(Number(params.shippingAmount) || 0),
    taxAmount: Math.round(Number(params.taxAmount) || 0),
    finalAmount: Math.round(Number(params.finalAmount) || 0),
  };

  // 3. Deterministic JSON serialization and SHA-256 hashing
  const serialized = JSON.stringify(canonicalData);
  return crypto.createHash('sha256').update(serialized).digest('hex');
}
