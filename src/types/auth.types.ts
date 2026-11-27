import { UserRole } from '../constants/index.js';
import type { ClientSession } from 'mongoose';

export interface UserPublicProfile {
  id: string;
  name: string;
  email: string;
  role: UserRole | 'admin' | 'finance_manager' | 'viewer';
  companyName?: string;
  phone?: string | number;
  avatarUrl?: string;
  stripeCustomerId?: string;
}

export interface IUser {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  role: UserRole | 'admin' | 'finance_manager' | 'viewer';
  companyName?: string;
  phone?: string | number;
  avatarUrl?: string;
  stripeCustomerId?: string;
  addresses?: string[];
  createdAt: Date;
  updatedAt: Date;
}

export interface LoginInput {
  email: string;
  password: string;
  rememberMe?: boolean;
}

export interface SignupInput {
  name: string;
  email: string;
  password: string;
  companyName?: string;
  phone?: string | number;
}

export interface UpdateProfileInput {
  name?: string;
  phone?: string | number;
  companyName?: string;
  avatarUrl?: string;
}

export interface AuthSessionResponse {
  user: UserPublicProfile;
  token: string;
  expiresAt: string;
}

export interface IUserFilter {
  role?: string;
  search?: string;
}

export interface IUserRepository {
  findByEmail(email: string): Promise<IUser | null>;
  findById(id: string): Promise<IUser | null>;
  findByStripeCustomerId?(stripeCustomerId: string): Promise<IUser | null>;
  listAll(limit?: number, skip?: number, filter?: IUserFilter): Promise<IUser[]>;
  count(filter?: IUserFilter): Promise<number>;
  create(userData: Omit<IUser, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<IUser>;
  update(id: string, data: Partial<IUser>, session?: ClientSession): Promise<IUser | null>;
  seedDefaultUsers(): Promise<void>;
}
