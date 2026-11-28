import { Router } from 'express';
import { subscriptionPlanController } from '../controllers/subscription-plan.controller.js';

const router = Router();

// Public Catalog / Admin Catalog root handler
router.get('/', (req, res, next) => {
  if (req.baseUrl.includes('/admin')) {
    return subscriptionPlanController.getAdminPlans(req, res, next);
  }
  return subscriptionPlanController.getPublicPlans(req, res, next);
});

// Checkout Endpoint
router.post('/checkout', (req, res, next) =>
  subscriptionPlanController.createSubscriptionCheckout(req, res, next)
);

// Admin Management & Stripe Sync Endpoints
router.get('/admin', (req, res, next) => subscriptionPlanController.getAdminPlans(req, res, next));
router.post('/admin', (req, res, next) => subscriptionPlanController.createPlan(req, res, next));

// Sync Stripe endpoints (supports both /subscription-plans/admin/sync-stripe, /subscription-plans/sync-stripe, and /admin/subscription-plans/sync-stripe)
router.post(['/admin/sync-stripe', '/sync-stripe'], (req, res, next) =>
  subscriptionPlanController.syncWithStripe(req, res, next)
);

// Toggle Plan Status (supports both /admin/:id/toggle and /:id/toggle)
router.patch(['/admin/:id/toggle', '/:id/toggle'], (req, res, next) =>
  subscriptionPlanController.togglePlanStatus(req, res, next)
);

// User Subscription Status & Access Gating Endpoints
router.get(['/my-subscription', '/check-access'], (req, res, next) =>
  subscriptionPlanController.getMySubscription(req, res, next)
);

// Subscriber-Only Video Streaming Endpoints (Mux Video Gated Behind Active Subscription)
router.get(['/video-stream/:lessonId', '/video-stream'], (req, res, next) =>
  subscriptionPlanController.getCourseVideoStream(req, res, next)
);

// Lookup by ID or Code
router.get('/:identifier', (req, res, next) =>
  subscriptionPlanController.getPlanByIdOrCode(req, res, next)
);

export default router;
