import type { Document, Types } from 'mongoose';

export type CategoryStatus = 'ACTIVE' | 'INACTIVE';

export interface ICategory {
  _id?: Types.ObjectId | string;
  id: string;
  name: string;
  slug: string;
  description?: string;
  parentCategory?: Types.ObjectId | string | null;
  image?: string;
  status: CategoryStatus;
  isDeleted: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface CreateCategoryDTO {
  name: string;
  slug?: string;
  description?: string;
  parentCategory?: string | null;
  image?: string;
  status?: CategoryStatus;
}

export interface UpdateCategoryDTO {
  name?: string;
  slug?: string;
  description?: string;
  parentCategory?: string | null;
  image?: string;
  status?: CategoryStatus;
  isDeleted?: boolean;
}
