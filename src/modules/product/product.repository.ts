import { Types, type ClientSession } from 'mongoose';
import {
  IProduct,
  IProductRepository,
  StockDeductionItem,
  StockDeductionResult,
  StockAvailabilityResult,
} from '../../types/product.types.js';
import { ProductModel } from '../../models/product.schema.js';
import { CategoryModel } from '../../models/category.schema.js';
import { ProductVariantModel } from '../../models/product-variant.schema.js';
import { InventoryModel } from '../../models/inventory.schema.js';
import { INITIAL_PRODUCTS } from '../../constants/initial-products.js';
import { isDatabaseConnected } from '../../config/database.js';
import { logger } from '../../config/logger.js';
import { BadRequestError } from '../../shared/errors/index.js';

export class InMemoryProductRepository implements IProductRepository {
  private products: Map<string, IProduct> = new Map();

  constructor() {
    this.seed();
  }

  private seed() {
    for (const p of INITIAL_PRODUCTS) {
      this.products.set(p.id, { ...p });
    }
  }

  async seedInitialCatalog(): Promise<void> {
    if (this.products.size === 0) {
      this.seed();
    }
  }

  async findAll(filter?: { category?: string; inStock?: boolean; search?: string; sort?: string }): Promise<IProduct[]> {
    let result = Array.from(this.products.values());
    if (filter?.category && filter.category !== 'all') {
      result = result.filter((p) => String(p.category || '').toLowerCase() === filter.category?.toLowerCase());
    }
    if (filter?.inStock !== undefined) {
      result = result.filter((p) => p.inStock === filter.inStock);
    }
    if (filter?.search) {
      const q = filter.search.toLowerCase();
      result = result.filter(
        (p) =>
          p.name.toLowerCase().includes(q) ||
          p.brand?.toLowerCase().includes(q) ||
          p.description?.toLowerCase().includes(q)
      );
    }
    return result.map((p) => ({ ...p }));
  }

  async findById(id: string, _session?: ClientSession): Promise<IProduct | null> {
    const product = this.products.get(id);
    return product ? { ...product } : null;
  }

  async checkAvailability(items: StockDeductionItem[]): Promise<StockAvailabilityResult> {
    const outOfStockItems: Array<{
      productId: string;
      name?: string;
      requested: number;
      available: number;
    }> = [];

    for (const item of items) {
      const product = this.products.get(item.productId);
      if (!product) {
        continue;
      }
      const available = product?.stockCount ?? 0;
      if (!product || !product.inStock || available < item.quantity) {
        outOfStockItems.push({
          productId: item.productId,
          name: product?.name,
          requested: item.quantity,
          available,
        });
      }
    }

    return {
      available: outOfStockItems.length === 0,
      outOfStockItems,
    };
  }

  async deductStock(items: StockDeductionItem[], _session?: ClientSession): Promise<StockDeductionResult> {
    const availability = await this.checkAvailability(items);
    if (!availability.available) {
      const firstFailed = availability.outOfStockItems[0];
      throw new BadRequestError(
        `Insufficient stock for product '${firstFailed.name || firstFailed.productId}': requested ${firstFailed.requested}, only ${firstFailed.available} available`
      );
    }

    const deductedItems: Array<{
      productId: string;
      quantity: number;
      remainingStock: number;
    }> = [];

    for (const item of items) {
      const product = this.products.get(item.productId);
      if (!product) continue;
      product.stockCount -= item.quantity;
      if (product.stockCount <= 0) {
        product.stockCount = 0;
        product.inStock = false;
      }
      product.updatedAt = new Date();
      deductedItems.push({
        productId: item.productId,
        quantity: item.quantity,
        remainingStock: product.stockCount,
      });
    }

    return { success: true, deductedItems };
  }

  async restoreStock(items: StockDeductionItem[], _session?: ClientSession): Promise<StockDeductionResult> {
    const deductedItems: Array<{
      productId: string;
      quantity: number;
      remainingStock: number;
    }> = [];

    for (const item of items) {
      let product = this.products.get(item.productId);
      if (!product) {
        const initial = INITIAL_PRODUCTS.find((p) => p.id === item.productId);
        if (initial) {
          product = { ...initial, stockCount: 0, inStock: false };
          this.products.set(item.productId, product);
        } else {
          continue;
        }
      }

      product.stockCount += item.quantity;
      product.inStock = product.stockCount > 0;
      product.updatedAt = new Date();
      deductedItems.push({
        productId: item.productId,
        quantity: item.quantity,
        remainingStock: product.stockCount,
      });
    }

    return { success: true, deductedItems };
  }
}

export class MongoProductRepository implements IProductRepository {
  private fallbackRepo = new InMemoryProductRepository();
  private hasSeeded = false;

  async seedInitialCatalog(): Promise<void> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.seedInitialCatalog();
    }

    try {
      const count = await ProductModel.countDocuments();
      if (count === 0) {
        logger.info('📦 Seeding initial product catalog in MongoDB Compass...');
        await ProductModel.insertMany(INITIAL_PRODUCTS);
        logger.info(`✅ Successfully seeded ${INITIAL_PRODUCTS.length} initial products into MongoDB`);
      }
      this.hasSeeded = true;
    } catch (err) {
      logger.error({ err }, 'Failed to check/seed initial product catalog in MongoDB');
    }
  }

  async findAll(filter?: { category?: string; inStock?: boolean; search?: string; sort?: string }): Promise<IProduct[]> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findAll(filter);
    }

    try {
      if (!this.hasSeeded) {
        await this.seedInitialCatalog();
      }

      const query: Record<string, any> = {
        isDeleted: false,
        status: { $ne: 'ARCHIVED' },
      };

      if (filter?.category && filter.category !== 'all') {
        if (Types.ObjectId.isValid(filter.category)) {
          query.category = new Types.ObjectId(filter.category);
        } else {
          // Look up category by slug
          const catDoc = await CategoryModel.findOne({
            slug: filter.category.toLowerCase(),
            isDeleted: false,
          }).lean();

          if (catDoc) {
            // Include both parent category and any child subcategories
            const subCats = await CategoryModel.find({
              parentCategory: (catDoc as any)._id,
              isDeleted: false,
            })
              .select('_id')
              .lean();

            const allCategoryIds = [(catDoc as any)._id, ...subCats.map((s: any) => s._id)];
            query.category = { $in: allCategoryIds };
          } else {
            query.category = filter.category;
          }
        }
      }

      if (filter?.inStock !== undefined) {
        query.inStock = filter.inStock;
      }

      if (filter?.search && filter.search.trim()) {
        const s = filter.search.trim();
        query.$or = [
          { name: { $regex: s, $options: 'i' } },
          { brand: { $regex: s, $options: 'i' } },
          { description: { $regex: s, $options: 'i' } },
          { shortDescription: { $regex: s, $options: 'i' } },
        ];
      }

      let sortQuery: Record<string, 1 | -1> = { rating: -1, reviewCount: -1 };
      if (filter?.sort === 'price-asc') sortQuery = { price: 1 };
      else if (filter?.sort === 'price-desc') sortQuery = { price: -1 };
      else if (filter?.sort === 'newest') sortQuery = { createdAt: -1 };
      else if (filter?.sort === 'rating') sortQuery = { rating: -1 };
      else if (filter?.sort === 'popular') sortQuery = { reviewCount: -1 };

      const docs = await ProductModel.find(query)
        .populate('category', 'name slug image')
        .sort(sortQuery)
        .lean();

      // Enrich products with variant pricing & summary
      const productIds = docs.map((d: any) => d._id);
      const allVariants = await ProductVariantModel.find({
        product: { $in: productIds },
        status: 'ACTIVE',
      }).lean();

      const variantsByProduct = new Map<string, any[]>();
      for (const v of allVariants) {
        const pIdStr = (v.product as any)?.toString();
        if (!variantsByProduct.has(pIdStr)) {
          variantsByProduct.set(pIdStr, []);
        }
        variantsByProduct.get(pIdStr)!.push(v);
      }

      const enriched = docs.map((doc: any) => {
        const pIdStr = doc._id.toString();
        const pVariants = variantsByProduct.get(pIdStr) || [];

        const prices = pVariants.map((v) => v.price).filter((p) => typeof p === 'number');
        const minPrice = prices.length > 0 ? Math.min(...prices) : doc.price;
        const maxPrice = prices.length > 0 ? Math.max(...prices) : doc.price;
        const hasMultiplePrices = minPrice !== maxPrice;

        return {
          ...doc,
          id: doc.id || pIdStr,
          price: minPrice,
          minPrice,
          maxPrice,
          hasMultiplePrices,
          variantsCount: pVariants.length,
          variantsSummary: pVariants.map((v) => ({
            id: v.id || v._id.toString(),
            sku: v.sku,
            title: v.title,
            price: v.price,
            compareAtPrice: v.compareAtPrice,
            attributes: v.attributes,
            isDefault: v.isDefault,
          })),
        };
      });

      return enriched as unknown as IProduct[];
    } catch (err) {
      logger.error({ err }, 'Failed to fetch products from MongoDB, using fallback');
      return this.fallbackRepo.findAll(filter);
    }
  }

  async findById(id: string, session?: ClientSession): Promise<IProduct | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findById(id, session);
    }

    try {
      const query = Types.ObjectId.isValid(id)
        ? { $or: [{ id }, { slug: id }, { _id: new Types.ObjectId(id) }] }
        : { $or: [{ id }, { slug: id }] };

      const doc: any = await ProductModel.findOne(query)
        .populate('category')
        .session(session || null)
        .lean();

      if (!doc) {
        return this.fallbackRepo.findById(id, session);
      }

      // Load active variants for this product
      const variants = await ProductVariantModel.find({
        product: doc._id,
        status: 'ACTIVE',
      })
        .session(session || null)
        .lean();

      // Fetch live inventories for all variants
      const variantObjectIds = variants.map((v) => v._id);
      const variantStringIds = variants.map((v) => v.id);
      const inventories = await InventoryModel.find({
        $or: [
          { variant: { $in: variantObjectIds } },
          { variantId: { $in: variantStringIds } },
          { productId: doc.id },
        ],
      })
        .session(session || null)
        .lean();

      const inventoryMap = new Map<string, any>();
      for (const inv of inventories) {
        if (inv.variant) inventoryMap.set(inv.variant.toString(), inv);
        if (inv.variantId) inventoryMap.set(inv.variantId, inv);
        if (inv.sku) inventoryMap.set(inv.sku.toUpperCase(), inv);
      }

      // Attach real-time inventory to each variant
      const enrichedVariants = variants.map((v: any) => {
        const inv =
          inventoryMap.get(v._id.toString()) ||
          inventoryMap.get(v.id) ||
          inventoryMap.get(v.sku.toUpperCase());

        const onHand = inv
          ? typeof inv.quantityOnHand === 'number'
            ? inv.quantityOnHand
            : inv.stockOnHand || 0
          : 50;
        const reserved = inv
          ? typeof inv.quantityReserved === 'number'
            ? inv.quantityReserved
            : inv.reservedStock || 0
          : 0;
        const committed = inv
          ? typeof inv.quantityCommitted === 'number'
            ? inv.quantityCommitted
            : inv.soldQuantity || 0
          : 0;
        const available = Math.max(0, onHand - reserved - committed);

        let status = 'IN_STOCK';
        if (available <= 0) status = 'OUT_OF_STOCK';
        else if (available <= (inv?.lowStockThreshold || 5)) status = 'LOW_STOCK';

        return {
          id: v.id || v._id.toString(),
          sku: v.sku,
          title: v.title,
          attributes: v.attributes || {},
          price: v.price,
          compareAtPrice: v.compareAtPrice,
          currency: v.currency || 'USD',
          images:
            v.images && v.images.length > 0
              ? v.images
              : doc.images && doc.images.length > 0
              ? doc.images
              : doc.imageUrl
              ? [doc.imageUrl]
              : [],
          isDefault: v.isDefault || false,
          inventory: {
            stockOnHand: onHand,
            reservedStock: reserved,
            soldQuantity: committed,
            availableStock: available,
            status,
            inStock: available > 0,
          },
        };
      });

      // Populate category breadcrumbs
      const breadcrumbs: Array<{ id: string; name: string; slug: string }> = [];
      if (doc.category) {
        if (doc.category.parentCategory) {
          const parentCat = await CategoryModel.findById(doc.category.parentCategory)
            .select('name slug')
            .lean();
          if (parentCat) {
            breadcrumbs.push({
              id: (parentCat as any)._id.toString(),
              name: parentCat.name,
              slug: parentCat.slug,
            });
          }
        }
        breadcrumbs.push({
          id: (doc.category as any)._id?.toString() || doc.category.id,
          name: doc.category.name,
          slug: doc.category.slug,
        });
      }

      const allPrices = enrichedVariants.map((v) => v.price).filter((p) => typeof p === 'number');
      const minPrice = allPrices.length > 0 ? Math.min(...allPrices) : doc.price;
      const maxPrice = allPrices.length > 0 ? Math.max(...allPrices) : doc.price;

      const totalStock = enrichedVariants.reduce(
        (sum, v) => sum + (v.inventory?.availableStock || 0),
        0
      );

      return {
        ...doc,
        id: doc.id || doc._id.toString(),
        price: minPrice,
        minPrice,
        maxPrice,
        hasMultiplePrices: minPrice !== maxPrice,
        inStock: totalStock > 0,
        stockCount: totalStock,
        variants: enrichedVariants,
        breadcrumbs,
      } as unknown as IProduct;
    } catch (err) {
      logger.error({ err, id }, 'Failed to find product by id in MongoDB, using fallback');
      return this.fallbackRepo.findById(id, session);
    }
  }

  async checkAvailability(items: StockDeductionItem[]): Promise<StockAvailabilityResult> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.checkAvailability(items);
    }

    try {
      const outOfStockItems: Array<{
        productId: string;
        name?: string;
        requested: number;
        available: number;
      }> = [];

      for (const item of items) {
        const product = await ProductModel.findOne({ id: item.productId }).lean();
        if (!product) {
          continue;
        }
        const available = product?.stockCount ?? 0;
        if (!product || !product.inStock || available < item.quantity) {
          outOfStockItems.push({
            productId: item.productId,
            name: product?.name,
            requested: item.quantity,
            available,
          });
        }
      }

      return {
        available: outOfStockItems.length === 0,
        outOfStockItems,
      };
    } catch (err) {
      logger.error({ err }, 'Error checking stock availability in MongoDB, using fallback');
      return this.fallbackRepo.checkAvailability(items);
    }
  }

  async deductStock(items: StockDeductionItem[], session?: ClientSession): Promise<StockDeductionResult> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.deductStock(items, session);
    }

    // 1. Verify availability of all items first
    const availability = await this.checkAvailability(items);
    if (!availability.available) {
      const firstFailed = availability.outOfStockItems[0];
      throw new BadRequestError(
        `Insufficient stock for product '${firstFailed.name || firstFailed.productId}': requested ${firstFailed.requested}, only ${firstFailed.available} available`
      );
    }

    // 2. Perform atomic stock deductions
    const deductedItems: Array<{
      productId: string;
      quantity: number;
      remainingStock: number;
    }> = [];

    for (const item of items) {
      const exists = await ProductModel.findOne({ id: item.productId }).session(session || null);
      if (!exists) {
        continue;
      }

      // Atomic compare-and-swap decrement: only decrement if stockCount >= quantity
      const updated = await ProductModel.findOneAndUpdate(
        { id: item.productId, stockCount: { $gte: item.quantity } },
        { $inc: { stockCount: -item.quantity } },
        { new: true, session: session || undefined }
      );

      if (!updated) {
        throw new BadRequestError(
          `Failed to reserve stock for product '${item.productId}'. Item may have just gone out of stock.`
        );
      }

      // If stock reached 0, mark inStock as false
      if (updated.stockCount <= 0) {
        await ProductModel.updateOne(
          { id: item.productId },
          { $set: { inStock: false, stockCount: 0 } },
          { session: session || undefined }
        );
        updated.inStock = false;
        updated.stockCount = 0;
      }

      deductedItems.push({
        productId: item.productId,
        quantity: item.quantity,
        remainingStock: updated.stockCount,
      });

      logger.info(
        { productId: item.productId, deducted: item.quantity, remaining: updated.stockCount },
        '📦 Item stock deducted'
      );
    }

    return { success: true, deductedItems };
  }

  async restoreStock(items: StockDeductionItem[], session?: ClientSession): Promise<StockDeductionResult> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.restoreStock(items, session);
    }

    const deductedItems: Array<{
      productId: string;
      quantity: number;
      remainingStock: number;
    }> = [];

    for (const item of items) {
      const updated = await ProductModel.findOneAndUpdate(
        { id: item.productId },
        {
          $inc: { stockCount: item.quantity },
          $set: { inStock: true },
        },
        { new: true, session: session || undefined }
      );

      if (updated) {
        deductedItems.push({
          productId: item.productId,
          quantity: item.quantity,
          remainingStock: updated.stockCount,
        });
        logger.info(
          { productId: item.productId, restored: item.quantity, newStock: updated.stockCount },
          '📦 Item stock restored'
        );
      }
    }

    return { success: true, deductedItems };
  }
}

export const productRepository: IProductRepository = new MongoProductRepository();
