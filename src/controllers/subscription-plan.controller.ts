import { Request, Response, NextFunction } from 'express';
import { subscriptionPlanService } from '../services/subscription-plan.service.js';
import { BillingInterval } from '../constants/subscription-enums.js';

export class SubscriptionPlanController {
  /**
   * Public: List all active & public subscription plans formatted for the Pricing Page
   * GET /api/subscription-plans
   */
  async getPublicPlans(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const plans = await subscriptionPlanService.getPublicPlansWithPricing();
      res.status(200).json({
        success: true,
        data: plans,
        count: plans.length,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Protected / Member: Check if current user has active subscription access to courses
   * GET /api/subscription-plans/my-subscription
   */
  async getMySubscription(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId =
        (req as any).user?.id ||
        (req.headers['x-user-id'] as string) ||
        (req.query.userId as string);
      const email = (req as any).user?.email || (req.query.email as string);

      const accessResult = await subscriptionPlanService.checkUserSubscriptionAccess({
        userId,
        email,
      });

      res.status(200).json({
        success: true,
        data: accessResult,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Admin: List all subscription plans with full Stripe references & inactive plans
   * GET /api/admin/subscription-plans
   */
  async getAdminPlans(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const plans = await subscriptionPlanService.getAllPlansForAdmin();
      res.status(200).json({
        success: true,
        data: plans,
        count: plans.length,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Public / Admin: Retrieve single subscription plan by ID or Code
   * GET /api/subscription-plans/:identifier
   */
  async getPlanByIdOrCode(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const identifier = String(req.params.identifier);
      const plan = await subscriptionPlanService.getPlanByIdOrCode(identifier);
      res.status(200).json({
        success: true,
        data: plan,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Admin: Create a new subscription plan with monthly & annual Stripe prices
   * POST /api/admin/subscription-plans
   */
  async createPlan(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const {
        name,
        code,
        description,
        features,
        limits,
        monthlyAmount,
        annualAmount,
        currency,
        trialDays,
        isPublic,
      } = req.body;

      if (!name || !code || typeof monthlyAmount !== 'number') {
        res.status(400).json({
          success: false,
          error: 'Missing required fields: name, code, and monthlyAmount are required.',
        });
        return;
      }

      const created = await subscriptionPlanService.createPlan({
        name,
        code,
        description,
        features: Array.isArray(features) ? features : [],
        limits,
        monthlyAmount,
        annualAmount,
        currency,
        trialDays,
        isPublic,
      });

      res.status(201).json({
        success: true,
        data: created,
        message: `Subscription plan '${name}' (${code}) successfully created and registered with Stripe.`,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Admin: Toggle a plan's active status or public visibility
   * PATCH /api/admin/subscription-plans/:id/toggle
   */
  async togglePlanStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const id = String(req.params.id);
      const { active, isPublic } = req.body;

      const updated = await subscriptionPlanService.togglePlanStatus(id, {
        active: typeof active === 'boolean' ? active : undefined,
        isPublic: typeof isPublic === 'boolean' ? isPublic : undefined,
      });

      res.status(200).json({
        success: true,
        data: updated,
        message: 'Plan status updated successfully.',
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Admin: Sync all subscription plans and prices with Stripe
   * POST /api/admin/subscription-plans/sync-stripe
   */
  async syncWithStripe(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await subscriptionPlanService.syncCatalogWithStripe();
      res.status(200).json({
        success: true,
        data: result,
        message: `Successfully synchronized ${result.syncedPlans} plans and ${result.syncedPrices} prices with Stripe.`,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Customer: Initiate Stripe Checkout Session for subscription enrollment with attempt tracking
   * POST /api/subscription-plans/checkout
   */
  async createSubscriptionCheckout(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { planCodeOrId, priceId, billingInterval, customerEmail, checkoutAttempt } = req.body;

      if (!planCodeOrId && !priceId) {
        res.status(400).json({
          success: false,
          error: 'Either priceId or planCodeOrId is required to start checkout.',
        });
        return;
      }

      const checkout = await subscriptionPlanService.createSubscriptionCheckout({
        planCodeOrId,
        priceId,
        billingInterval: billingInterval as BillingInterval,
        customerEmail,
        customerId: (req as any).user?.stripeCustomerId,
        userId: (req as any).user?.id,
        checkoutAttempt: checkoutAttempt ? Number(checkoutAttempt) : undefined,
      });

      res.status(200).json({
        success: true,
        data: checkout,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Protected / Subscriber Only: Get Mux video stream credentials & URLs for course classroom
   * Gated strictly behind an active Stripe course subscription.
   * GET /api/subscription-plans/video-stream/:lessonId
   */
  async getCourseVideoStream(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const lessonId = String(req.params.lessonId || req.query.lessonId || 'lesson-1');
      const userId =
        (req as any).user?.id ||
        (req.headers['x-user-id'] as string) ||
        (req.query.userId as string);
      const email = (req as any).user?.email || (req.query.email as string);

      const videoData = await subscriptionPlanService.getCourseVideoStream({
        lessonId,
        userId,
        email,
      });

      res.status(200).json({
        success: true,
        data: videoData,
      });
    } catch (err) {
      next(err);
    }
  }
}

export const subscriptionPlanController = new SubscriptionPlanController();
