import { Router } from 'express';
import { reservationController } from './reservation.controller.js';

const router = Router();

router.post('/', reservationController.createReservation);
router.post('/sweep', reservationController.triggerSweep);
router.get('/:orderId', reservationController.getReservation);
router.post('/:orderId/commit', reservationController.commitReservation);
router.post('/:orderId/cancel', reservationController.cancelReservation);

export default router;
