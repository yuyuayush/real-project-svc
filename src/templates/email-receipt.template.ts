import { Order } from '../types/order.types.js';
import { formatCurrency, formatDate } from '../utils/formatters.js';
import { env } from '../config/env.js';

/**
 * Renders an enterprise-grade, responsive HTML receipt email.
 * Designed with a modern, high-conversion visual aesthetic compatible with
 * Gmail, Apple Mail, Outlook, and mobile email clients.
 */
export function renderReceiptEmailHtml(order: Order): string {
  const formattedTotal = formatCurrency(order.total, order.currency);
  const formattedSubtotal = formatCurrency(order.subtotal ?? order.total, order.currency);
  const formattedTax = formatCurrency(order.tax ?? 0, order.currency);
  const formattedShipping = formatCurrency(order.shipping ?? 0, order.currency);
  const formattedDiscount = order.discount && order.discount > 0 ? formatCurrency(order.discount, order.currency) : null;
  const formattedDate = formatDate(order.payment?.paidAt || order.createdAt || new Date());
  const paymentMethodLabel = (order.payment?.paymentMethodType || 'Card').toUpperCase();
  const txRef = order.payment?.stripePaymentIntentId || order.payment?.stripeChargeId || 'N/A';

  // Render items rows with product thumbnail and variant badges
  const itemsHtml = (order.items || [])
    .map((item) => {
      const uPrice = typeof item.price === 'number' ? item.price : 0;
      const qty = typeof item.quantity === 'number' ? item.quantity : 1;
      const tPrice = uPrice * qty;
      const imgSrc = item.imageUrl || item.image;
      
      const variantTags = item.variantSnapshot && typeof item.variantSnapshot === 'object'
        ? Object.entries(item.variantSnapshot)
            .map(([k, v]) => `<span style="display: inline-block; background: #f1f5f9; color: #475569; font-size: 11px; font-weight: 500; padding: 2px 7px; border-radius: 4px; margin-right: 4px; margin-top: 4px;">${escapeHtml(k)}: ${escapeHtml(String(v))}</span>`)
            .join('')
        : '';

      return `
      <tr>
        <td style="padding: 16px 0; border-bottom: 1px solid #f1f5f9; vertical-align: top; width: 64px;">
          ${
            imgSrc
              ? `<img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(item.name)}" width="56" height="56" style="width: 56px; height: 56px; object-fit: cover; border-radius: 8px; border: 1px solid #e2e8f0; display: block;" />`
              : `<div style="width: 56px; height: 56px; border-radius: 8px; background: #f8fafc; border: 1px solid #e2e8f0; text-align: center; line-height: 56px; font-size: 20px;">📦</div>`
          }
        </td>
        <td style="padding: 16px 12px; border-bottom: 1px solid #f1f5f9; vertical-align: middle;">
          <div style="font-weight: 600; color: #0f172a; font-size: 14px; line-height: 1.4;">${escapeHtml(item.name)}</div>
          ${item.description ? `<div style="color: #64748b; font-size: 12px; line-height: 1.4; margin-top: 2px;">${escapeHtml(item.description)}</div>` : ''}
          ${variantTags ? `<div>${variantTags}</div>` : ''}
          <div style="color: #64748b; font-size: 12px; margin-top: 6px; font-weight: 500;">
            Qty: <span style="color: #0f172a; font-weight: 600;">${qty}</span> &times; ${formatCurrency(uPrice, order.currency)}
          </div>
        </td>
        <td style="padding: 16px 0; border-bottom: 1px solid #f1f5f9; text-align: right; font-weight: 700; color: #0f172a; font-size: 15px; vertical-align: middle; white-space: nowrap;">
          ${formatCurrency(tPrice, order.currency)}
        </td>
      </tr>
      `;
    })
    .join('');

  // Shipping destination snippet
  const shippingAddr = order.shippingAddress || (order.customer as any)?.address;
  const shippingHtml = shippingAddr && (shippingAddr.line1 || shippingAddr.city)
    ? `
    <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 18px 20px; margin-top: 24px;">
      <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; margin-bottom: 6px;">
        📍 Shipping Destination
      </div>
      <div style="font-weight: 600; font-size: 14px; color: #0f172a;">${escapeHtml(shippingAddr.fullName || order.customer.name)}</div>
      <div style="color: #475569; font-size: 13px; line-height: 1.5; margin-top: 3px;">
        ${escapeHtml(shippingAddr.line1 || '')}${shippingAddr.line2 ? `, ${escapeHtml(shippingAddr.line2)}` : ''}<br>
        ${escapeHtml(shippingAddr.city || '')}, ${escapeHtml(shippingAddr.state || '')} ${escapeHtml(shippingAddr.postalCode || '')}<br>
        ${escapeHtml(shippingAddr.country || 'United States')}
      </div>
    </div>
    `
    : '';

  return `
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Payment Receipt #${order.orderNumber} - ${escapeHtml(env.STORE_NAME)}</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      background-color: #f1f5f9;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
      color: #1e293b;
    }
    table {
      border-collapse: collapse;
      mso-table-lspace: 0pt;
      mso-table-rspace: 0pt;
    }
    .email-container {
      max-width: 620px;
      margin: 32px auto;
      background-color: #ffffff;
      border-radius: 14px;
      overflow: hidden;
      box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.05), 0 8px 10px -6px rgba(0, 0, 0, 0.03);
      border: 1px solid #e2e8f0;
    }
    .btn-primary {
      display: inline-block;
      background-color: #2563eb;
      color: #ffffff !important;
      text-decoration: none;
      font-weight: 600;
      font-size: 14px;
      padding: 13px 28px;
      border-radius: 8px;
      box-shadow: 0 2px 4px rgba(37, 99, 235, 0.2);
    }
    .btn-secondary {
      display: inline-block;
      background-color: #ffffff;
      color: #334155 !important;
      text-decoration: none;
      font-weight: 600;
      font-size: 13px;
      padding: 12px 24px;
      border-radius: 8px;
      border: 1px solid #cbd5e1;
      margin-left: 10px;
    }
    @media only screen and (max-width: 600px) {
      .email-container { margin: 10px !important; width: auto !important; }
      .header-pad { padding: 28px 20px !important; }
      .content-pad { padding: 24px 18px !important; }
      .meta-grid { display: block !important; }
      .meta-col { width: 100% !important; margin-bottom: 12px !important; }
      .btn-secondary { margin-left: 0 !important; margin-top: 10px !important; display: block !important; }
      .btn-primary { display: block !important; }
    }
  </style>
</head>
<body style="margin: 0; padding: 20px 0; background-color: #f1f5f9;">

  <div class="email-container">
    
    <!-- BRAND & HERO HEADER -->
    <div class="header-pad" style="background: linear-gradient(135deg, #0f172a 0%, #1e293b 100%); padding: 36px 36px 32px; text-align: center; color: #ffffff;">
      <div style="font-size: 13px; font-weight: 700; letter-spacing: 0.12em; text-transform: uppercase; color: #94a3b8; margin-bottom: 8px;">
        ${escapeHtml(env.STORE_NAME)}
      </div>

      <!-- Emerald Verified Badge -->
      <div style="display: inline-block; background: rgba(16, 185, 129, 0.15); border: 1px solid rgba(16, 185, 129, 0.4); color: #34d399; font-size: 11px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; padding: 5px 14px; border-radius: 9999px; margin-bottom: 14px;">
        &#10004; Payment Confirmed &amp; Verified
      </div>

      <h1 style="margin: 0 0 6px 0; font-size: 26px; font-weight: 700; letter-spacing: -0.02em; color: #ffffff;">
        Thank You For Your Order!
      </h1>
      <p style="margin: 0; color: #cbd5e1; font-size: 14px;">
        Receipt for Order <strong style="color: #ffffff; letter-spacing: 0.02em;">#${escapeHtml(order.orderNumber)}</strong>
      </p>
    </div>

    <!-- MAIN BODY CONTENT -->
    <div class="content-pad" style="padding: 32px 36px;">
      
      <p style="font-size: 15px; line-height: 1.6; margin: 0 0 20px 0; color: #334155;">
        Hi <strong>${escapeHtml(order.customer.name)}</strong>,<br>
        Your payment has been successfully processed. We're now preparing your items for delivery. Below is your official receipt and order summary.
      </p>

      <!-- ORDER DETAILS METADATA CARD -->
      <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; padding: 18px 20px; margin-bottom: 28px;">
        <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
          <tr>
            <td style="color: #64748b; padding-bottom: 8px; width: 40%;">Order Number:</td>
            <td style="text-align: right; font-weight: 600; color: #0f172a; font-family: monospace; font-size: 13px; padding-bottom: 8px;">
              ${escapeHtml(order.orderNumber)}
            </td>
          </tr>
          <tr>
            <td style="color: #64748b; padding-bottom: 8px;">Transaction Date:</td>
            <td style="text-align: right; font-weight: 600; color: #0f172a; padding-bottom: 8px;">
              ${formattedDate}
            </td>
          </tr>
          <tr>
            <td style="color: #64748b; padding-bottom: 8px;">Payment Method:</td>
            <td style="text-align: right; font-weight: 600; color: #0f172a; padding-bottom: 8px;">
              💳 ${paymentMethodLabel} &bull;&bull;&bull;&bull;
            </td>
          </tr>
          <tr>
            <td style="color: #64748b;">Transaction Reference:</td>
            <td style="text-align: right; font-family: monospace; font-size: 11px; color: #64748b;">
              ${escapeHtml(txRef)}
            </td>
          </tr>
        </table>
      </div>

      <!-- ORDER ITEMS TABLE -->
      <div style="border-bottom: 2px solid #0f172a; padding-bottom: 8px; margin-bottom: 8px;">
        <span style="font-size: 14px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: #0f172a;">
          Purchased Items
        </span>
      </div>

      <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px;">
        <tbody>
          ${itemsHtml}
        </tbody>
      </table>

      <!-- FINANCIAL SUMMARY BREAKDOWN -->
      <div style="background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 20px 22px; margin-bottom: 24px;">
        <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
          <tr>
            <td style="padding: 5px 0; color: #64748b;">Subtotal</td>
            <td style="padding: 5px 0; text-align: right; font-weight: 500; color: #1e293b;">${formattedSubtotal}</td>
          </tr>
          ${
            formattedDiscount
              ? `<tr>
                  <td style="padding: 5px 0; color: #059669; font-weight: 500;">Special Discount</td>
                  <td style="padding: 5px 0; text-align: right; font-weight: 600; color: #059669;">-${formattedDiscount}</td>
                </tr>`
              : ''
          }
          <tr>
            <td style="padding: 5px 0; color: #64748b;">Estimated Shipping</td>
            <td style="padding: 5px 0; text-align: right; font-weight: 500; color: #1e293b;">
              ${order.shipping === 0 ? '<span style="color: #059669; font-weight: 600;">FREE</span>' : formattedShipping}
            </td>
          </tr>
          <tr>
            <td style="padding: 5px 0; color: #64748b;">Estimated Sales Tax</td>
            <td style="padding: 5px 0; text-align: right; font-weight: 500; color: #1e293b;">${formattedTax}</td>
          </tr>
          <tr>
            <td colspan="2" style="padding-top: 10px;"><div style="border-top: 2px dashed #e2e8f0;"></div></td>
          </tr>
          <tr>
            <td style="padding-top: 14px; font-size: 16px; font-weight: 700; color: #0f172a;">Total Paid</td>
            <td style="padding-top: 14px; text-align: right; font-size: 20px; font-weight: 800; color: #0f172a;">
              ${formattedTotal} <span style="font-size: 12px; font-weight: 600; color: #64748b;">${(order.currency || 'USD').toUpperCase()}</span>
            </td>
          </tr>
        </table>
      </div>

      <!-- SHIPPING ADDRESS CARD -->
      ${shippingHtml}

      <!-- CALL TO ACTION BUTTONS -->
      <div style="text-align: center; margin: 34px 0 24px 0;">
        <a href="${env.CLIENT_URL}/orders/${order.id}" class="btn-primary" target="_blank">
          View Order Status &amp; Tracking
        </a>
        <a href="${env.CLIENT_URL}/api/v1/orders/${order.id}/invoice/download" class="btn-secondary" target="_blank">
          Download PDF Invoice
        </a>
      </div>

      <!-- SECURITY GUARANTEE -->
      <div style="background-color: #f8fafc; border-radius: 8px; padding: 12px 16px; text-align: center; font-size: 12px; color: #64748b; margin-bottom: 24px;">
        🔒 <strong>Verified Secure Transaction</strong> &bull; Protected by 256-bit SSL Encryption &amp; Stripe Gateway.
      </div>

      <!-- FOOTER & LEGAL -->
      <div style="border-top: 1px solid #e2e8f0; padding-top: 24px; font-size: 12px; color: #94a3b8; text-align: center; line-height: 1.6;">
        Questions about your order? Contact our support team anytime at 
        <a href="mailto:${env.SUPPORT_EMAIL}" style="color: #2563eb; text-decoration: none; font-weight: 600;">${env.SUPPORT_EMAIL}</a>.<br>
        <strong>${escapeHtml(env.SELLER_COMPANY_NAME)}</strong> &bull; Tax ID: ${escapeHtml(env.SELLER_TAX_ID)}<br>
        ${escapeHtml(env.SELLER_ADDRESS_LINE1)}, ${escapeHtml(env.SELLER_ADDRESS_CITY)}, ${escapeHtml(env.SELLER_ADDRESS_STATE)} ${escapeHtml(env.SELLER_ADDRESS_POSTAL_CODE)}<br>
        &copy; ${new Date().getFullYear()} ${escapeHtml(env.STORE_NAME)}. All rights reserved.
      </div>

    </div>
  </div>

</body>
</html>
  `.trim();
}

/**
 * Renders an executive, cleanly formatted ASCII/Unicode plain-text receipt.
 * Perfect for low-bandwidth environments, SMS/text logs, and developer readability.
 */
export function renderReceiptPlainText(order: Order): string {
  const formattedTotal = formatCurrency(order.total, order.currency);
  const formattedSubtotal = formatCurrency(order.subtotal ?? order.total, order.currency);
  const formattedTax = formatCurrency(order.tax ?? 0, order.currency);
  const formattedShipping = order.shipping === 0 ? 'FREE' : formatCurrency(order.shipping ?? 0, order.currency);
  const formattedDate = formatDate(order.payment?.paidAt || order.createdAt || new Date());
  const paymentMethod = (order.payment?.paymentMethodType || 'Card').toUpperCase();
  const txRef = order.payment?.stripePaymentIntentId || order.payment?.stripeChargeId || 'N/A';

  const itemsList = (order.items || [])
    .map((item, idx) => {
      const uPrice = typeof item.price === 'number' ? item.price : 0;
      const qty = typeof item.quantity === 'number' ? item.quantity : 1;
      const tPrice = uPrice * qty;
      const itemTitle = `  ${idx + 1}. ${item.name}`;
      const itemMeta = `     Qty: ${qty}  |  Unit Price: ${formatCurrency(uPrice, order.currency)}  |  Total: ${formatCurrency(tPrice, order.currency)}`;
      return `${itemTitle}\n${itemMeta}`;
    })
    .join('\n\n');

  const shippingAddr = order.shippingAddress || (order.customer as any)?.address;
  const shippingText = shippingAddr && shippingAddr.line1
    ? `SHIPPING DESTINATION:
  Recipient : ${shippingAddr.fullName || order.customer.name}
  Address   : ${shippingAddr.line1}${shippingAddr.line2 ? `, ${shippingAddr.line2}` : ''}
  City/State: ${shippingAddr.city || ''}, ${shippingAddr.state || ''} ${shippingAddr.postalCode || ''}
  Country   : ${shippingAddr.country || 'US'}`
    : `CUSTOMER:
  Name  : ${order.customer.name}
  Email : ${order.customer.email}`;

  return `
================================================================================
                           ${env.STORE_NAME.toUpperCase()}
                              OFFICIAL PAYMENT RECEIPT
================================================================================

ORDER NUMBER     : #${order.orderNumber}
PAYMENT STATUS   : CONFIRMED & VERIFIED (PAID)
TRANSACTION DATE : ${formattedDate}
PAYMENT METHOD   : ${paymentMethod} (STRIPE GATEWAY)
TRANSACTION ID   : ${txRef}

--------------------------------------------------------------------------------
${shippingText}
--------------------------------------------------------------------------------
PURCHASED ITEMS:

${itemsList}

--------------------------------------------------------------------------------
PAYMENT BREAKDOWN:
  Subtotal       : ${formattedSubtotal}
  ${order.discount && order.discount > 0 ? `Discount       : -${formatCurrency(order.discount, order.currency)}\n  ` : ''}Estimated Tax  : ${formattedTax}
  Shipping       : ${formattedShipping}
  ------------------------------------------------------------------------------
  TOTAL PAID     : ${formattedTotal} ${(order.currency || 'USD').toUpperCase()}
================================================================================

  View Order Status & Tracking:
  ${env.CLIENT_URL}/orders/${order.id}

  Download Official Tax Invoice (PDF):
  ${env.CLIENT_URL}/api/v1/orders/${order.id}/invoice/download

  Customer Support: ${env.SUPPORT_EMAIL}
  ${env.SELLER_COMPANY_NAME} | Tax ID: ${env.SELLER_TAX_ID}
  ${env.SELLER_ADDRESS_LINE1}, ${env.SELLER_ADDRESS_CITY}, ${env.SELLER_ADDRESS_STATE} ${env.SELLER_ADDRESS_POSTAL_CODE}

================================================================================
`.trim();
}

function escapeHtml(str: string): string {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
