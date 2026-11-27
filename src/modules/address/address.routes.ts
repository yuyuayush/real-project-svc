import { Router } from 'express';
import { AddressController } from './address.controller.js';
import { optionalAuth } from '../../shared/middleware/auth.middleware.js';

const router = Router();

// Gracefully resolve user if session cookie or header is present, allowing fallback
router.use(optionalAuth);

router.get('/', AddressController.list);
router.post('/', AddressController.create);
router.get('/:id', AddressController.getById);
router.put('/:id', AddressController.update);
router.patch('/:id', AddressController.update);
router.delete('/:id', AddressController.delete);
router.patch('/:id/default', AddressController.setDefault);

export default router;
