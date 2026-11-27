import mongoose, { Schema, Document, Types } from 'mongoose';
import { ICategory, CategoryStatus } from '../types/category.types.js';

export interface ICategoryDocument extends Omit<ICategory, '_id' | 'id'>, Document {
  _id: Types.ObjectId;
  id: string;
}

export const CategorySchema = new Schema<ICategoryDocument>(
  {
    name: { type: String, required: true, trim: true },
    slug: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      index: true,
    },
    description: { type: String, trim: true },
    parentCategory: {
      type: Schema.Types.ObjectId,
      ref: 'Category',
      default: null,
      index: true,
      validate: {
        validator: function (this: any, val: any) {
          if (val && this._id && val.toString() === this._id.toString()) {
            return false;
          }
          return true;
        },
        message: 'Circular category reference: A category cannot be its own parent.',
      },
    },
    image: { type: String, trim: true },
    status: {
      type: String,
      enum: ['ACTIVE', 'INACTIVE'],
      default: 'ACTIVE',
      index: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
  },
  {
    timestamps: true,
    collection: 'categories',
    toJSON: {
      virtuals: true,
      transform: (_doc, ret) => {
        ret.id = (ret._id as any)?.toString() || ret.id;
        delete (ret as Record<string, unknown>)._id;
        delete (ret as Record<string, unknown>).__v;
        return ret;
      },
    },
  }
);

// Indexes for hierarchical traversal and filtering
CategorySchema.index({ status: 1, isDeleted: 1 });
CategorySchema.index({ parentCategory: 1, status: 1 });

/**
 * Pre-save validation: Prevent circular category relationships
 */
CategorySchema.pre('save', async function (next) {
  if (this.isModified('parentCategory') && this.parentCategory) {
    // 1. Direct self-reference check
    if (this._id && this.parentCategory.toString() === this._id.toString()) {
      return next(new Error('Circular category reference: A category cannot be its own parent.'));
    }

    // 2. Ancestor hierarchy loop traversal check
    let currentParentId: any = this.parentCategory;
    const visited = new Set<string>();
    if (this._id) {
      visited.add(this._id.toString());
    }

    while (currentParentId) {
      const parentIdStr = currentParentId.toString();
      if (visited.has(parentIdStr)) {
        return next(
          new Error('Circular category reference: Category creates an infinite loop in the category tree.')
        );
      }
      visited.add(parentIdStr);

      const parentDoc: any = await (this.constructor as any)
        .findById(currentParentId)
        .select('parentCategory')
        .lean();

      if (!parentDoc) break;
      currentParentId = parentDoc.parentCategory;
    }
  }

  // Auto-generate slug if missing
  if (!this.slug && this.name) {
    this.slug = this.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  next();
});

export const CategoryModel =
  (mongoose.models.Category as mongoose.Model<ICategoryDocument>) ||
  mongoose.model<ICategoryDocument>('Category', CategorySchema, 'categories');

export default CategoryModel;
