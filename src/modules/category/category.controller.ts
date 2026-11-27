import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { CategoryModel } from '../../models/category.schema.js';
import { ProductModel } from '../../models/product.schema.js';
import { asyncHandler } from '../../shared/utils/async-handler.js';
import { ApiResponse } from '../../shared/responses/api-response.js';
import { NotFoundError } from '../../shared/errors/index.js';

export class CategoryController {
  /**
   * GET /api/v1/categories
   * List all active categories with product counts and hierarchy
   */
  static listCategories = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const categories = await CategoryModel.find({
      status: 'ACTIVE',
      isDeleted: false,
    })
      .sort({ name: 1 })
      .lean();

    // Aggregate product counts per category
    const productCountMap = new Map<string, number>();
    try {
      const productCounts = await ProductModel.aggregate([
        { $match: { isDeleted: false, status: { $ne: 'ARCHIVED' } } },
        { $group: { _id: '$category', count: { $sum: 1 } } },
      ]);

      for (const item of productCounts) {
        if (item._id) {
          productCountMap.set(item._id.toString(), item.count);
        }
      }
    } catch {
      // Fallback if aggregation fails
    }

    // Build hierarchy and assign product counts
    const idToCategoryMap = new Map<string, any>();
    const rootCategories: any[] = [];

    for (const cat of categories) {
      const catId = (cat as any)._id?.toString() || cat.id;
      const directCount = productCountMap.get(catId) || 0;

      const formatted = {
        id: catId,
        _id: catId,
        name: cat.name,
        slug: cat.slug,
        description: cat.description || '',
        image: cat.image || '',
        parentCategory: (cat.parentCategory as any)?.toString() || null,
        productCount: directCount,
        subcategories: [] as any[],
      };

      idToCategoryMap.set(catId, formatted);
    }

    // Connect parents and children, and accumulate parent counts
    for (const cat of idToCategoryMap.values()) {
      if (cat.parentCategory && idToCategoryMap.has(cat.parentCategory)) {
        const parent = idToCategoryMap.get(cat.parentCategory);
        parent.subcategories.push(cat);
        parent.productCount += cat.productCount;
      } else {
        rootCategories.push(cat);
      }
    }

    // Return both hierarchical roots and full flat list
    const flatList = Array.from(idToCategoryMap.values());

    res.status(200).json({
      success: true,
      count: flatList.length,
      data: flatList,
      tree: rootCategories,
    });
  });

  /**
   * GET /api/v1/categories/:slug
   * Retrieve a single category with parent (breadcrumbs) and subcategories
   */
  static getCategoryBySlug = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const slugOrId = req.params.slug as string;

    const query: Record<string, any> = {
      status: 'ACTIVE',
      isDeleted: false,
    };

    if (Types.ObjectId.isValid(slugOrId)) {
      query.$or = [{ _id: new Types.ObjectId(slugOrId) }, { slug: slugOrId.toLowerCase() }];
    } else {
      query.slug = slugOrId.toLowerCase();
    }

    const category = await CategoryModel.findOne(query).lean();

    if (!category) {
      throw new NotFoundError(`Category '${slugOrId}' not found`);
    }

    const catId = (category as any)._id.toString();

    // Fetch parent category for breadcrumbs if available
    let parentCategoryDoc = null;
    if (category.parentCategory) {
      parentCategoryDoc = await CategoryModel.findById(category.parentCategory)
        .select('name slug image')
        .lean();
    }

    // Fetch subcategories
    const subcategories = await CategoryModel.find({
      parentCategory: (category as any)._id,
      status: 'ACTIVE',
      isDeleted: false,
    })
      .select('name slug description image')
      .sort({ name: 1 })
      .lean();

    // Calculate product count (this category + subcategories)
    const subcategoryIds = subcategories.map((s: any) => s._id);
    const allCategoryIds = [(category as any)._id, ...subcategoryIds];

    const productCount = await ProductModel.countDocuments({
      category: { $in: allCategoryIds },
      isDeleted: false,
      status: { $ne: 'ARCHIVED' },
    });

    const result = {
      id: catId,
      _id: catId,
      name: category.name,
      slug: category.slug,
      description: category.description || '',
      image: category.image || '',
      parentCategory: parentCategoryDoc
        ? {
            id: (parentCategoryDoc as any)._id.toString(),
            name: parentCategoryDoc.name,
            slug: parentCategoryDoc.slug,
          }
        : null,
      subcategories: subcategories.map((s: any) => ({
        id: s._id.toString(),
        name: s.name,
        slug: s.slug,
        description: s.description,
        image: s.image,
      })),
      productCount,
    };

    ApiResponse.success(res, result);
  });
}
