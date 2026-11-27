import { Router } from 'express';
import { inventoryController } from './inventory.controller.js';

const router = Router();

router.get('/', inventoryController.getInventory);
router.post('/adjust', inventoryController.adjustStock);
router.get('/reservations/:orderId', inventoryController.getReservation);
router.get('/ledger/:variantId', inventoryController.getLedger);
router.get('/:variantId', inventoryController.getVariant);

export default router;
