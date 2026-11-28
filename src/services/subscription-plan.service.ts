import { v4 as uuidv4 } from 'uuid';
import {
  subscriptionPlanRepository,
  SubscriptionPlanRepository,
  ISubscriptionPlanWithPrices,
} from '../repositories/subscription-plan.repository.js';
import { stripeService } from './stripe.service.js';
import { subscriptionBillingService } from './subscription-billing.service.js';
import {
  ISubscriptionPlan,
  ISubscriptionPrice,
} from '../types/subscription.types.js';
import { BillingInterval, SubscriptionStatus } from '../constants/subscription-enums.js';
import {
  SubscriptionModel,
  SubscriptionPlanModel,
  SubscriptionPriceModel,
  BillingCustomerModel,
} from '../models/index.js';
import { logger } from '../config/logger.js';
import { BadRequestError, NotFoundError, ForbiddenError } from '../errors/app-error.js';
import { env } from '../config/env.js';

export interface CreatePlanRequestInput {
  name: string;
  code: string;
  description?: string;
  features: string[];
  limits?: Record<string, any>;
  monthlyAmount: number;
  annualAmount?: number;
  currency?: string;
  trialDays?: number;
  isPublic?: boolean;
}

export class SubscriptionPlanService {
  constructor(private planRepo: SubscriptionPlanRepository = subscriptionPlanRepository) {}

  /**
   * Fetch active, public plans formatted for the customer-facing Pricing Page.
   * Auto-synchronizes with Stripe if database catalog is empty.
   */
  async getPublicPlansWithPricing(): Promise<Array<ISubscriptionPlanWithPrices & {
    defaultPrice?: ISubscriptionPrice;
    monthlyPrice?: ISubscriptionPrice;
    annualPrice?: ISubscriptionPrice;
    monthlyEquivalentAnnual?: number;
    annualSavingsPercent?: number;
    currency: string;
  }>> {
    let plans = await this.planRepo.findAllPlans({ active: true, isPublic: true });

    // If local catalog is empty, perform a real-time sync with user's Stripe account
    if (plans.length === 0) {
      try {
        await this.syncCatalogWithStripe();
        plans = await this.planRepo.findAllPlans({ active: true, isPublic: true });
      } catch (err: any) {
        logger.warn({ err: err.message }, 'Auto-sync from Stripe during getPublicPlansWithPricing encountered error');
      }
    }

    return plans.map((plan) => {
      const activePrices = (plan.prices || []).filter((p) => p.active);
      const monthly = activePrices.find(
        (p) => p.billingInterval === BillingInterval.MONTH && p.intervalCount === 1
      );
      const annual = activePrices.find(
        (p) => p.billingInterval === BillingInterval.YEAR && p.intervalCount === 1
      );
      const defaultPrice = activePrices.find((p) => p.isDefault) || monthly || activePrices[0];
      const currency = defaultPrice?.currency || 'USD';

      let monthlyEquivalentAnnual: number | undefined;
      let annualSavingsPercent: number | undefined;

      if (annual && monthly && monthly.unitAmount > 0) {
        monthlyEquivalentAnnual = Math.round(annual.unitAmount / 12);
        const fullYearMonthly = monthly.unitAmount * 12;
        annualSavingsPercent = Math.max(
          0,
          Math.round(((fullYearMonthly - annual.unitAmount) / fullYearMonthly) * 100)
        );
      }

      return {
        ...plan,
        defaultPrice,
        monthlyPrice: monthly,
        annualPrice: annual,
        monthlyEquivalentAnnual,
        annualSavingsPercent,
        currency,
      };
    });
  }

  /**
   * Fetch all plans with comprehensive Stripe references for Admin Dashboard
   */
  async getAllPlansForAdmin(): Promise<ISubscriptionPlanWithPrices[]> {
    let plans = await this.planRepo.findAllPlans();
    if (plans.length === 0) {
      try {
        await this.syncCatalogWithStripe();
        plans = await this.planRepo.findAllPlans();
      } catch (err: any) {
        logger.warn({ err: err.message }, 'Auto-sync from Stripe during getAllPlansForAdmin encountered error');
      }
    }
    return plans;
  }

  /**
   * Fetch single plan by ID or Code
   */
  async getPlanByIdOrCode(identifier: string): Promise<ISubscriptionPlanWithPrices> {
    const plan = await this.planRepo.findPlanByIdOrCode(identifier);
    if (!plan) {
      throw new NotFoundError(`Subscription plan '${identifier}' not found`);
    }
    return plan;
  }

  /**
   * Check if a user holds an active or trialing course subscription.
   * Enables subscriber-only access gating on protected course materials.
   */
  async checkUserSubscriptionAccess(identifier: {
    userId?: string;
    email?: string;
  }): Promise<{
    hasAccess: boolean;
    subscription: {
      id: string;
      stripeSubscriptionId: string;
      status: string;
      planId: string;
      planName: string;
      planCode: string;
      description?: string;
      features: string[];
      unitAmount: number;
      currency: string;
      billingInterval: string;
      intervalCount: number;
      currentPeriodStart: Date;
      currentPeriodEnd: Date;
      cancelAtPeriodEnd: boolean;
      trialEnd?: Date;
      latestInvoiceId?: string;
    } | null;
    message?: string;
  }> {
    const { userId, email } = identifier;

    if (!userId && !email) {
      return {
        hasAccess: false,
        subscription: null,
        message: 'No user credentials provided. Please sign in.',
      };
    }

    const activeStatuses = [SubscriptionStatus.ACTIVE, SubscriptionStatus.TRIALING];

    // 1. Try finding active subscription directly by userId
    let subscription = null;
    if (userId) {
      subscription = await SubscriptionModel.findOne({
        userId,
        status: { $in: activeStatuses },
      })
        .sort({ createdAt: -1 })
        .lean();
    }

    // 2. If not found by userId, try finding through BillingCustomer by email or userId
    if (!subscription && (email || userId)) {
      const customerQueries: Array<Record<string, unknown>> = [];
      if (email) customerQueries.push({ email: email.toLowerCase() });
      if (userId) customerQueries.push({ userId });

      const billingCustomers = await BillingCustomerModel.find({
        $or: customerQueries,
      }).lean();

      if (billingCustomers.length > 0) {
        const stripeCustomerIds = billingCustomers.map((c) => c.stripeCustomerId);
        subscription = await SubscriptionModel.findOne({
          stripeCustomerId: { $in: stripeCustomerIds },
          status: { $in: activeStatuses },
        })
          .sort({ createdAt: -1 })
          .lean();
      }
    }

    if (!subscription) {
      return {
        hasAccess: false,
        subscription: null,
        message: 'No active course subscription found. Please subscribe to unlock course materials.',
      };
    }

    // Resolve plan and price details for full subscriber UI
    const plan = await SubscriptionPlanModel.findOne({ id: subscription.planId }).lean();
    const price = await SubscriptionPriceModel.findOne({ stripePriceId: subscription.stripePriceId }).lean();

    return {
      hasAccess: true,
      subscription: {
        id: subscription.id,
        stripeSubscriptionId: subscription.stripeSubscriptionId,
        status: subscription.status,
        planId: subscription.planId,
        planName: plan?.name || 'Enrolled Language Course',
        planCode: plan?.code || 'COURSE',
        description: plan?.description,
        features: (plan?.features as string[]) || [],
        unitAmount: subscription.unitAmount || price?.unitAmount || 0,
        currency: subscription.currency,
        billingInterval: subscription.billingInterval,
        intervalCount: subscription.intervalCount,
        currentPeriodStart: subscription.currentPeriodStart,
        currentPeriodEnd: subscription.currentPeriodEnd,
        cancelAtPeriodEnd: subscription.cancelAtPeriodEnd,
        trialEnd: subscription.trialEnd,
        latestInvoiceId: subscription.latestInvoiceId,
      },
    };
  }

  /**
   * Create a new plan and provision its Product and Prices in Stripe
   */
  async createPlan(input: CreatePlanRequestInput): Promise<ISubscriptionPlanWithPrices> {
    const existing = await this.planRepo.findPlanByIdOrCode(input.code);
    if (existing) {
      throw new BadRequestError(`Subscription plan with code '${input.code}' already exists`);
    }

    const currency = (input.currency || env.STRIPE_CURRENCY).toUpperCase();

    // 1. Provision Product directly in Stripe
    const stripeProduct = await stripeService.createProduct({
      name: input.name,
      description: input.description,
      metadata: {
        planCode: input.code,
      },
    });

    const planId = stripeProduct.id;
    const planDoc: ISubscriptionPlan = {
      id: planId,
      name: input.name,
      code: input.code.toUpperCase(),
      description: input.description,
      features: input.features || [],
      limits: input.limits || {},
      active: true,
      isPublic: input.isPublic !== false,
      displayOrder: 99,
      metadata: { stripeProductId: stripeProduct.id },
    };

    const savedPlan = await this.planRepo.upsertPlan(planDoc);
    const createdPrices: ISubscriptionPrice[] = [];

    // 2. Provision Monthly Price in Stripe
    const spMonthlyPrice = await stripeService.createPrice({
      productId: stripeProduct.id,
      unitAmount: input.monthlyAmount,
      currency,
      recurring: { interval: 'month', interval_count: 1 },
      nickname: `${input.name} Monthly`,
    });

    const monthlyPriceDoc: ISubscriptionPrice = {
      id: spMonthlyPrice.id,
      planId,
      stripeProductId: stripeProduct.id,
      stripePriceId: spMonthlyPrice.id,
      currency,
      unitAmount: input.monthlyAmount,
      billingInterval: BillingInterval.MONTH,
      intervalCount: 1,
      trialDays: input.trialDays || 0,
      active: true,
      isDefault: true,
      nickname: `${input.name} Monthly`,
    };
    await this.planRepo.upsertPrice(monthlyPriceDoc);
    createdPrices.push(monthlyPriceDoc);

    // 3. Provision Annual Price in Stripe if provided
    if (input.annualAmount && input.annualAmount > 0) {
      const spAnnualPrice = await stripeService.createPrice({
        productId: stripeProduct.id,
        unitAmount: input.annualAmount,
        currency,
        recurring: { interval: 'year', interval_count: 1 },
        nickname: `${input.name} Annual`,
      });

      const annualPriceDoc: ISubscriptionPrice = {
        id: spAnnualPrice.id,
        planId,
        stripeProductId: stripeProduct.id,
        stripePriceId: spAnnualPrice.id,
        currency,
        unitAmount: input.annualAmount,
        billingInterval: BillingInterval.YEAR,
        intervalCount: 1,
        trialDays: input.trialDays || 0,
        active: true,
        isDefault: false,
        nickname: `${input.name} Annual`,
      };
      await this.planRepo.upsertPrice(annualPriceDoc);
      createdPrices.push(annualPriceDoc);
    }

    return {
      ...savedPlan,
      prices: createdPrices,
    };
  }

  /**
   * Toggle Plan Active or Public Visibility
   */
  async togglePlanStatus(
    id: string,
    updates: { active?: boolean; isPublic?: boolean }
  ): Promise<ISubscriptionPlan> {
    const updated = await this.planRepo.togglePlanStatus(id, updates);
    if (!updated) {
      throw new NotFoundError(`Plan '${id}' not found for status update`);
    }
    return updated;
  }

  /**
   * PULL AND SYNCHRONIZE DIRECTLY FROM STRIPE ACCOUNT
   * Single Source of Truth: Stripe Product & Price Catalog.
   * Only data originating from the user's connected Stripe account is saved.
   * Any obsolete/hardcoded plans are purged.
   */
  async syncCatalogWithStripe(): Promise<{
    syncedPlans: number;
    syncedPrices: number;
    details: Array<{ code: string; name: string; stripeProductId: string; priceCount: number }>;
  }> {
    logger.info('🔄 Synchronizing subscription catalog directly from connected Stripe account...');

    // 1. Fetch live products from user's Stripe account
    const stripeProducts = await stripeService.listProducts({ limit: 100 });
    const activeProducts = stripeProducts.filter((p) => p.active);

    // 2. Fetch live recurring prices from user's Stripe account
    const stripePrices = await stripeService.listPrices({ limit: 100 });
    const activePrices = stripePrices.filter((pr) => pr.active);

    logger.info(
      { totalProducts: stripeProducts.length, activeProducts: activeProducts.length, totalPrices: stripePrices.length },
      'Fetched live Stripe catalog'
    );

    // Map prices by Product ID
    const pricesByProduct = new Map<string, typeof activePrices>();
    for (const pr of activePrices) {
      const prodId = typeof pr.product === 'string' ? pr.product : (pr.product as any)?.id;
      if (!prodId) continue;
      const existing = pricesByProduct.get(prodId) || [];
      existing.push(pr);
      pricesByProduct.set(prodId, existing);
    }

    const details: Array<{ code: string; name: string; stripeProductId: string; priceCount: number }> = [];
    const validPlanIds: string[] = [];
    const validPriceIds: string[] = [];
    const usedCodes = new Set<string>();

    let displayIndex = 1;
    for (const product of activeProducts) {
      // Determine unique plan code
      let rawCode = product.metadata?.planCode || product.name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
      rawCode = rawCode.replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 32);
      if (!rawCode) rawCode = `PLAN_${product.id.slice(-6).toUpperCase()}`;

      let code = rawCode;
      let counter = 2;
      while (usedCodes.has(code)) {
        code = `${rawCode.slice(0, 28)}_${counter++}`;
      }
      usedCodes.add(code);

      // Extract features from Stripe product marketing features, metadata, or description
      const features: string[] = [];
      if (Array.isArray((product as any).marketing_features) && (product as any).marketing_features.length > 0) {
        for (const mf of (product as any).marketing_features) {
          if (mf && typeof mf.name === 'string' && mf.name.trim()) {
            features.push(mf.name.trim());
          }
        }
      }

      if (features.length === 0 && product.metadata?.features) {
        const parts = product.metadata.features.split(/[,\n]/);
        for (const p of parts) {
          if (p.trim()) features.push(p.trim());
        }
      }

      if (features.length === 0 && product.description) {
        // Create clean bullet highlights from description
        const sentences = product.description
          .split(/[.\n]/)
          .map((s) => s.trim())
          .filter((s) => s.length > 3);
        const uniqueSentences = Array.from(new Set(sentences));
        features.push(...uniqueSentences.slice(0, 5));
      }

      if (features.length === 0) {
        features.push(`Full access to ${product.name}`);
        features.push('Complete lesson materials & digital curriculum');
        features.push('Self-paced conversational exercises & quizzes');
        features.push('24/7 access on web & mobile platforms');
      }

      const planDoc: ISubscriptionPlan = {
        id: product.id,
        name: product.name,
        code,
        description: product.description || '',
        features,
        limits: {},
        active: product.active,
        isPublic: product.active,
        displayOrder: displayIndex++,
        metadata: product.metadata || {},
      };

      await this.planRepo.upsertPlan(planDoc);
      validPlanIds.push(product.id);

      // Upsert attached Stripe prices
      const attachedPrices = pricesByProduct.get(product.id) || [];
      for (const pr of attachedPrices) {
        const interval = (pr.recurring?.interval as BillingInterval) || BillingInterval.MONTH;
        const intervalCount = pr.recurring?.interval_count || 1;

        const priceDoc: ISubscriptionPrice = {
          id: pr.id,
          planId: product.id,
          stripeProductId: product.id,
          stripePriceId: pr.id,
          currency: (pr.currency || 'USD').toUpperCase(),
          unitAmount: pr.unit_amount || 0,
          billingInterval: interval,
          intervalCount,
          trialDays: pr.recurring?.trial_period_days || 0,
          active: pr.active,
          isDefault: interval === BillingInterval.MONTH && intervalCount === 1,
          nickname: pr.nickname || `${product.name} (${intervalCount > 1 ? `${intervalCount} ` : ''}${interval})`,
          metadata: pr.metadata || {},
        };

        await this.planRepo.upsertPrice(priceDoc);
        validPriceIds.push(pr.id);
      }

      details.push({
        code,
        name: product.name,
        stripeProductId: product.id,
        priceCount: attachedPrices.length,
      });
    }

    // Purge any stale / hardcoded plans that do not exist in the connected Stripe account
    await this.planRepo.purgeNonStripePlans(validPlanIds, validPriceIds);

    logger.info(
      { syncedPlans: validPlanIds.length, syncedPrices: validPriceIds.length },
      '✅ Stripe subscription catalog synchronization completed successfully'
    );

    return {
      syncedPlans: validPlanIds.length,
      syncedPrices: validPriceIds.length,
      details,
    };
  }

  /**
   * Initiate a Stripe Checkout Session for subscription enrollment with checkout attempt tracking
   */
  async createSubscriptionCheckout(params: {
    planCodeOrId?: string;
    priceId?: string;
    billingInterval?: BillingInterval;
    customerEmail?: string;
    customerId?: string;
    userId?: string;
    checkoutAttempt?: number;
  }): Promise<{
    sessionId: string;
    sessionUrl: string;
    planName: string;
    amount: number;
    currency: string;
    checkoutAttempt: number;
    attemptId: string;
  }> {
    let resolvedPrice: ISubscriptionPrice | null = null;
    let resolvedPlan: ISubscriptionPlanWithPrices | null = null;

    if (params.priceId) {
      resolvedPrice = await this.planRepo.findPriceByIdOrStripeId(params.priceId);
      if (resolvedPrice) {
        resolvedPlan = await this.planRepo.findPlanByIdOrCode(resolvedPrice.planId);
      }
    }

    if (!resolvedPrice && params.planCodeOrId) {
      resolvedPlan = await this.planRepo.findPlanByIdOrCode(params.planCodeOrId);
      if (resolvedPlan) {
        if (params.billingInterval) {
          resolvedPrice =
            resolvedPlan.prices.find(
              (p) => p.billingInterval === params.billingInterval && p.active
            ) || null;
        }
        if (!resolvedPrice) {
          resolvedPrice = resolvedPlan.prices.find((p) => p.isDefault && p.active) || resolvedPlan.prices[0] || null;
        }
      }
    }

    if (!resolvedPlan || !resolvedPrice) {
      throw new NotFoundError(
        `Could not resolve a valid Stripe subscription price for '${params.priceId || params.planCodeOrId}'`
      );
    }

    // 1. Record checkout attempt for full lifecycle audit & recovery tracking
    const { attemptId, attemptNumber } = await subscriptionBillingService.recordCheckoutAttempt({
      planId: resolvedPlan.id,
      planCode: resolvedPlan.code,
      priceId: resolvedPrice.id,
      stripePriceId: resolvedPrice.stripePriceId,
      amount: resolvedPrice.unitAmount,
      currency: resolvedPrice.currency,
      userId: params.userId,
      customerEmail: params.customerEmail,
      attemptNumber: params.checkoutAttempt,
    });

    const appClientUrl = env.CLIENT_URL || 'http://localhost:3000';
    const successUrl = `${appClientUrl}/pricing?session_id={CHECKOUT_SESSION_ID}&success=true&plan=${encodeURIComponent(resolvedPlan.code)}`;
    const cancelUrl = `${appClientUrl}/pricing?canceled=true`;

    const session = await stripeService.createSubscriptionCheckoutSession({
      priceId: resolvedPrice.stripePriceId,
      customerId: params.customerId,
      customerEmail: params.customerEmail,
      successUrl,
      cancelUrl,
      metadata: {
        planId: resolvedPlan.id,
        planCode: resolvedPlan.code,
        priceId: resolvedPrice.id,
        stripePriceId: resolvedPrice.stripePriceId,
        checkoutAttempt: String(attemptNumber),
        attemptId,
        userId: params.userId || '',
        customerEmail: params.customerEmail || '',
        isSubscription: 'true',
      },
    });

    // 2. Associate generated Stripe Checkout Session ID with this attempt
    await subscriptionBillingService.updateCheckoutAttemptStatus(
      session.sessionId,
      'INITIATED',
      { planCode: resolvedPlan.code, priceId: resolvedPrice.id }
    );

    return {
      sessionId: session.sessionId,
      sessionUrl: session.sessionUrl,
      planName: resolvedPlan.name,
      amount: resolvedPrice.unitAmount,
      currency: resolvedPrice.currency,
      checkoutAttempt: attemptNumber,
      attemptId,
    };
  }

  /**
   * Subscriber-only Mux video stream access provider.
   * Gated strictly behind active or trialing Stripe course subscription.
   */
  async getCourseVideoStream(params: {
    lessonId: string;
    userId?: string;
    email?: string;
  }): Promise<{
    lessonId: string;
    title: string;
    description: string;
    duration: string;
    streamUrl: string;
    posterUrl: string;
    mux: {
      envKey: string;
      playbackId: string;
    };
    subscription: {
      planName: string;
      planCode: string;
      status: string;
    };
  }> {
    const access = await this.checkUserSubscriptionAccess({
      userId: params.userId,
      email: params.email,
    });

    if (!access.hasAccess || !access.subscription) {
      throw new ForbiddenError(
        'Active course subscription required to stream classroom videos. Please subscribe to gain access.',
        'SUBSCRIPTION_REQUIRED',
        { requiresSubscription: true }
      );
    }

    const LESSON_CATALOG: Record<string, { title: string; description: string; duration: string }> = {
      'lesson-1': {
        title: 'Module 1: Vowels & Consonants Mastery',
        description: 'Master foundational pronunciation, vowel mouth placements, and consonant sound variations.',
        duration: '12m 30s',
      },
      'lesson-2': {
        title: 'Module 1: Accent Pitch & Pronunciation',
        description: 'Understand intonation curves, syllable stress, and native speaker vocal inflection.',
        duration: '10m 15s',
      },
      'lesson-3': {
        title: 'Module 1: Essential Greetings & Numbers',
        description: 'Learn day-to-day salutations, formal vs informal greetings, and numerical counting systems.',
        duration: '15m 00s',
      },
      'lesson-4': {
        title: 'Module 2: Food, Ordering & Dining Out',
        description: 'Navigate restaurants, order dishes, handle dietary preferences, and pay the bill like a local.',
        duration: '14m 45s',
      },
      'lesson-5': {
        title: 'Module 2: Directions & City Travel',
        description: 'Ask for directions, understand public transit signs, subway maps, and hailing taxis.',
        duration: '16m 20s',
      },
      'lesson-6': {
        title: 'Module 3: Verb Conjugation in Present & Past',
        description: 'Structured drills on regular and irregular verb conjugations in real-world everyday contexts.',
        duration: '20m 10s',
      },
      'lesson-7': {
        title: 'Module 4: Business Meetings & Formal Correspondence',
        description: 'Advanced honorific language, email etiquette, and professional negotiation phrasing.',
        duration: '25m 00s',
      },
    };

    const resolved = LESSON_CATALOG[params.lessonId] || {
      title: params.lessonId.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
      description: 'Full high-definition video lesson with expert native speaker commentary.',
      duration: '15m 00s',
    };

    return {
      lessonId: params.lessonId,
      title: resolved.title,
      description: resolved.description,
      duration: resolved.duration,
      streamUrl: `https://stream.mux.com/${env.MUX_PLAYBACK_ID}.m3u8`,
      posterUrl: `https://image.mux.com/${env.MUX_PLAYBACK_ID}/thumbnail.jpg?time=2`,
      mux: {
        envKey: env.MUX_ENV_KEY,
        playbackId: env.MUX_PLAYBACK_ID,
      },
      subscription: {
        planName: access.subscription.planName,
        planCode: access.subscription.planCode,
        status: access.subscription.status,
      },
    };
  }
}

export const subscriptionPlanService = new SubscriptionPlanService();
