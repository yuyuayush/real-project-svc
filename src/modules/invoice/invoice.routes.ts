import { Router } from 'express';
import { InvoiceController } from './invoice.controller.js';
import { optionalAuth, requireRole } from '../../shared/middleware/auth.middleware.js';
import { UserRole } from '../../constants/index.js';

const router = Router();

// 1. My invoices (Customer/Admin with authentication)
router.get('/my', optionalAuth, InvoiceController.getMyInvoices);

// 2. Lookup invoice / PDF by order ID (Optional auth: allow guest retrieval if demo mode)
router.get('/by-order/:orderId', optionalAuth, InvoiceController.getByOrderId);
router.get('/by-order/:orderId/pdf', optionalAuth, InvoiceController.downloadByOrderId);

// 3. Admin listing and bulk operations
router.get('/', optionalAuth, requireRole(UserRole.ADMIN), InvoiceController.listAll);

// 4. Single invoice by invoice ID & PDF generation
router.get('/:id', optionalAuth, InvoiceController.getById);
router.post('/:id/regenerate-pdf', optionalAuth, requireRole(UserRole.ADMIN), InvoiceController.regeneratePdf);

export default router;
