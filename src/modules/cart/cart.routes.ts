import { Router } from 'express';
import { CartController } from './cart.controller.js';
import { optionalAuth } from '../../shared/middleware/auth.middleware.js';

const router = Router();

// Gracefully resolve user if session cookie or header is present
router.use(optionalAuth);

router.get('/', CartController.getCart);
router.post('/sync', CartController.syncCart);
router.post('/items', CartController.addItem);
router.put('/items/:productId', CartController.updateQuantity);
router.patch('/items/:productId', CartController.updateQuantity);
router.delete('/items/:productId', CartController.removeItem);
router.post('/items/:productId/save-for-later', CartController.saveForLater);
router.post('/saved/:productId/move-to-cart', CartController.moveToCart);
router.delete('/saved/:productId', CartController.removeSavedItem);
router.delete('/', CartController.clearCart);

export default router;
