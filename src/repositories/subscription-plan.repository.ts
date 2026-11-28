import {
  SubscriptionPlanModel,
  ISubscriptionPlanDocument,
  SubscriptionPriceModel,
  ISubscriptionPriceDocument,
} from '../models/index.js';
import {
  ISubscriptionPlan,
  ISubscriptionPrice,
} from '../types/subscription.types.js';
import { isDatabaseConnected } from '../config/database.js';
import { logger } from '../config/logger.js';

export interface ISubscriptionPlanWithPrices extends ISubscriptionPlan {
  prices: ISubscriptionPrice[];
}

export class SubscriptionPlanRepository {
  private fallbackPlans = new Map<string, ISubscriptionPlan>();
  private fallbackPrices = new Map<string, ISubscriptionPrice>();

  /**
   * Find all plans with their associated prices
   */
  async findAllPlans(filter?: {
    active?: boolean;
    isPublic?: boolean;
  }): Promise<ISubscriptionPlanWithPrices[]> {
    if (!isDatabaseConnected()) {
      const uniquePlans = Array.from(new Set(this.fallbackPlans.values()));
      return uniquePlans
        .filter((p) => {
          if (filter?.active !== undefined && p.active !== filter.active) return false;
          if (filter?.isPublic !== undefined && p.isPublic !== filter.isPublic) return false;
          return true;
        })
        .sort((a, b) => a.displayOrder - b.displayOrder)
        .map((p) => {
          const prices = Array.from(new Set(this.fallbackPrices.values())).filter(
            (price) => price.planId === p.id && (filter?.active === undefined || price.active === filter.active)
          );
          return { ...p, prices };
        });
    }

    const query: Record<string, unknown> = {};
    if (filter?.active !== undefined) query.active = filter.active;
    if (filter?.isPublic !== undefined) query.isPublic = filter.isPublic;

    const plans = await SubscriptionPlanModel.find(query)
      .sort({ displayOrder: 1, createdAt: 1 })
      .lean();

    const planIds = plans.map((p) => p.id);
    const priceQuery: Record<string, unknown> = { planId: { $in: planIds } };
    if (filter?.active !== undefined) priceQuery.active = filter.active;

    const prices = await SubscriptionPriceModel.find(priceQuery).lean();

    return plans.map((plan) => {
      const planPrices = prices.filter((pr) => pr.planId === plan.id);
      return {
        ...(plan as unknown as ISubscriptionPlan),
        prices: planPrices as unknown as ISubscriptionPrice[],
      };
    });
  }

  /**
   * Find a plan by its local ID or business Code
   */
  async findPlanByIdOrCode(identifier: string): Promise<ISubscriptionPlanWithPrices | null> {
    if (!isDatabaseConnected()) {
      const plan = this.fallbackPlans.get(identifier) || this.fallbackPlans.get(identifier.toUpperCase());
      if (!plan) return null;
      const prices = Array.from(new Set(this.fallbackPrices.values())).filter(
        (price) => price.planId === plan.id
      );
      return { ...plan, prices };
    }

    const plan = await SubscriptionPlanModel.findOne({
      $or: [{ id: identifier }, { code: identifier.toUpperCase() }],
    }).lean();

    if (!plan) return null;

    const prices = await SubscriptionPriceModel.find({ planId: plan.id }).lean();
    return {
      ...(plan as unknown as ISubscriptionPlan),
      prices: prices as unknown as ISubscriptionPrice[],
    };
  }

  /**
   * Find price by local ID or Stripe Price ID
   */
  async findPriceByIdOrStripeId(identifier: string): Promise<ISubscriptionPrice | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackPrices.get(identifier) || null;
    }

    const price = await SubscriptionPriceModel.findOne({
      $or: [{ id: identifier }, { stripePriceId: identifier }],
    }).lean();

    return price ? (price as unknown as ISubscriptionPrice) : null;
  }

  /**
   * Create or update a business plan (matches by ID or Code)
   */
  async upsertPlan(plan: ISubscriptionPlan): Promise<ISubscriptionPlan> {
    if (!isDatabaseConnected()) {
      this.fallbackPlans.set(plan.id, plan);
      this.fallbackPlans.set(plan.code, plan);
      return plan;
    }

    const updated = await SubscriptionPlanModel.findOneAndUpdate(
      { $or: [{ id: plan.id }, { code: plan.code }] },
      { $set: plan },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    return updated as unknown as ISubscriptionPlan;
  }

  /**
   * Create or update a price under a plan
   */
  async upsertPrice(price: ISubscriptionPrice): Promise<ISubscriptionPrice> {
    if (!isDatabaseConnected()) {
      this.fallbackPrices.set(price.id, price);
      this.fallbackPrices.set(price.stripePriceId, price);
      return price;
    }

    const updated = await SubscriptionPriceModel.findOneAndUpdate(
      { stripePriceId: price.stripePriceId },
      { $set: price },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    ).lean();

    return updated as unknown as ISubscriptionPrice;
  }

  /**
   * Purge all plans and prices that are not part of the active Stripe catalog
   */
  async purgeNonStripePlans(validPlanIds: string[], validPriceIds: string[]): Promise<{
    deletedPlans: number;
    deletedPrices: number;
  }> {
    if (!isDatabaseConnected()) {
      for (const [key, p] of this.fallbackPlans.entries()) {
        if (!validPlanIds.includes(p.id)) {
          this.fallbackPlans.delete(key);
        }
      }
      for (const [key, pr] of this.fallbackPrices.entries()) {
        if (!validPriceIds.includes(pr.stripePriceId)) {
          this.fallbackPrices.delete(key);
        }
      }
      return { deletedPlans: 0, deletedPrices: 0 };
    }

    try {
      const planRes = await SubscriptionPlanModel.deleteMany({
        id: { $nin: validPlanIds },
      });
      const priceRes = await SubscriptionPriceModel.deleteMany({
        stripePriceId: { $nin: validPriceIds },
      });

      logger.info(
        { deletedPlans: planRes.deletedCount, deletedPrices: priceRes.deletedCount },
        'Cleaned up obsolete non-Stripe plans and prices from MongoDB'
      );

      return {
        deletedPlans: planRes.deletedCount || 0,
        deletedPrices: priceRes.deletedCount || 0,
      };
    } catch (err: any) {
      logger.warn({ err: err.message }, 'Failed to purge obsolete plans');
      return { deletedPlans: 0, deletedPrices: 0 };
    }
  }

  /**
   * Toggle plan active or public status
   */
  async togglePlanStatus(
    id: string,
    updates: { active?: boolean; isPublic?: boolean }
  ): Promise<ISubscriptionPlan | null> {
    if (!isDatabaseConnected()) {
      const plan = this.fallbackPlans.get(id);
      if (!plan) return null;
      if (updates.active !== undefined) plan.active = updates.active;
      if (updates.isPublic !== undefined) plan.isPublic = updates.isPublic;
      plan.updatedAt = new Date();
      this.fallbackPlans.set(id, plan);
      this.fallbackPlans.set(plan.code, plan);
      return plan;
    }

    const updated = await SubscriptionPlanModel.findOneAndUpdate(
      { $or: [{ id }, { code: id.toUpperCase() }] },
      { $set: { ...updates, updatedAt: new Date() } },
      { new: true }
    ).lean();

    return updated ? (updated as unknown as ISubscriptionPlan) : null;
  }
}

export const subscriptionPlanRepository = new SubscriptionPlanRepository();
