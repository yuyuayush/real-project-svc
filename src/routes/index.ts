import { Router } from 'express';
import checkoutRoutes from './checkout.routes.js';
import paymentRoutes from './payment.routes.js';
import webhookRoutes from './webhook.routes.js';
import orderRoutes from './order.routes.js';
import invoiceRoutes from './invoice.routes.js';
import testRoutes from './test.routes.js';
import authRoutes from './auth.routes.js';
import addressRoutes from './address.routes.js';
import cartRoutes from './cart.routes.js';
import userRoutes from './user.routes.js';
import productRoutes from './product.routes.js';
import categoryRoutes from '../modules/category/category.routes.js';
import inventoryRoutes from './inventory.routes.js';
import { reservationRoutes } from '../modules/reservations/index.js';
import refundRoutes from './refund.routes.js';
import adminDlqRoutes from './admin-dlq.routes.js';

const apiRouter = Router();

apiRouter.use('/auth', authRoutes);
apiRouter.use('/users', userRoutes);
apiRouter.use('/addresses', addressRoutes);
apiRouter.use('/cart', cartRoutes);
apiRouter.use('/products', productRoutes);
apiRouter.use('/categories', categoryRoutes);
apiRouter.use('/inventory', inventoryRoutes);
apiRouter.use('/reservations', reservationRoutes);
apiRouter.use('/checkout', checkoutRoutes);
apiRouter.use('/payments', paymentRoutes);
apiRouter.use('/webhooks', webhookRoutes);
apiRouter.use('/orders', orderRoutes);
apiRouter.use('/invoices', invoiceRoutes);
apiRouter.use('/test', testRoutes);
apiRouter.use('/refunds', refundRoutes);
apiRouter.use('/admin/refunds', refundRoutes);
apiRouter.use('/admin/dlq', adminDlqRoutes);

export default apiRouter;
