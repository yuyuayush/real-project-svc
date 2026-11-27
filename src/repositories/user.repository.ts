import { v4 as uuidv4 } from 'uuid';
import type { ClientSession } from 'mongoose';
import { IUser, IUserRepository, IUserFilter } from '../types/index.js';
import { UserModel } from '../models/user.schema.js';
import { isDatabaseConnected } from '../config/database.js';
import { logger } from '../config/logger.js';
import { hashPassword } from '../utils/crypto.js';

export class InMemoryUserRepository implements IUserRepository {
  private users: Map<string, IUser> = new Map();

  async findByEmail(email: string): Promise<IUser | null> {
    const normalized = email.trim().toLowerCase();
    for (const user of this.users.values()) {
      if (user.email.toLowerCase() === normalized) {
        return { ...user };
      }
    }
    return null;
  }

  async findById(id: string): Promise<IUser | null> {
    const user = this.users.get(id);
    return user ? { ...user } : null;
  }

  async findByStripeCustomerId(stripeCustomerId: string): Promise<IUser | null> {
    for (const user of this.users.values()) {
      if (user.stripeCustomerId === stripeCustomerId) {
        return { ...user };
      }
    }
    return null;
  }

  async listAll(limit: number = 100, skip: number = 0, filter?: IUserFilter): Promise<IUser[]> {
    let list = Array.from(this.users.values());
    if (filter?.role && filter.role !== 'all') {
      list = list.filter((u) => u.role === filter.role);
    }
    if (filter?.search) {
      const q = filter.search.toLowerCase();
      list = list.filter(
        (u) =>
          u.name.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q) ||
          (u.companyName && u.companyName.toLowerCase().includes(q)) ||
          u.id.toLowerCase().includes(q)
      );
    }
    return list.slice(skip, skip + limit).map((u) => ({ ...u }));
  }

  async count(filter?: IUserFilter): Promise<number> {
    const list = await this.listAll(10000, 0, filter);
    return list.length;
  }

  async create(userData: Omit<IUser, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<IUser> {
    const now = new Date();
    const newUser: IUser = {
      id: userData.id || `usr_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
      email: userData.email.toLowerCase(),
      name: userData.name,
      passwordHash: userData.passwordHash,
      role: userData.role,
      companyName: userData.companyName,
      phone: userData.phone,
      avatarUrl: userData.avatarUrl,
      stripeCustomerId: userData.stripeCustomerId,
      createdAt: now,
      updatedAt: now,
    };
    this.users.set(newUser.id, newUser);
    return { ...newUser };
  }

  async update(id: string, data: Partial<IUser>, session?: ClientSession): Promise<IUser | null> {
    const user = this.users.get(id);
    if (!user) return null;
    const updated: IUser = {
      ...user,
      ...data,
      updatedAt: new Date(),
    };
    this.users.set(id, updated);
    return { ...updated };
  }

  async seedDefaultUsers(): Promise<void> {
    const demo = await this.findByEmail('demo@payflow.io');
    if (!demo) {
      const hash = hashPassword('password123');
      await this.create({
        id: 'usr_pf_892348912',
        email: 'demo@payflow.io',
        name: 'Alex Morgan',
        passwordHash: hash,
        role: 'admin',
        companyName: 'Acme Payments Corp',
        avatarUrl:
          'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=256&q=80',
      });
    }

    const admin = await this.findByEmail('admin@payflow.io');
    if (!admin) {
      const hash = hashPassword('payflow2026');
      await this.create({
        id: 'usr_pf_110293847',
        email: 'admin@payflow.io',
        name: 'Elena Rostova',
        passwordHash: hash,
        role: 'admin',
        companyName: 'Global Fintech Labs',
        avatarUrl:
          'https://images.unsplash.com/photo-1580489944761-15a19d654956?auto=format&fit=crop&w=256&q=80',
      });
    }
  }
}

export class MongoUserRepository implements IUserRepository {
  private fallbackRepo = new InMemoryUserRepository();

  async findByEmail(email: string): Promise<IUser | null> {
    const normalized = email.trim().toLowerCase();
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findByEmail(normalized);
    }
    const doc = await UserModel.findOne({ email: normalized }).lean();
    return doc ? (doc as unknown as IUser) : null;
  }

  async findById(id: string): Promise<IUser | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findById(id);
    }
    const doc = await UserModel.findOne({ id }).lean();
    return doc ? (doc as unknown as IUser) : null;
  }

  async findByStripeCustomerId(stripeCustomerId: string): Promise<IUser | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findByStripeCustomerId(stripeCustomerId);
    }
    const doc = await UserModel.findOne({ stripeCustomerId }).lean();
    return doc ? (doc as unknown as IUser) : null;
  }

  async listAll(limit: number = 100, skip: number = 0, filter?: IUserFilter): Promise<IUser[]> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.listAll(limit, skip, filter);
    }
    const query: Record<string, unknown> = {};
    if (filter?.role && filter.role !== 'all') {
      query.role = filter.role;
    }
    if (filter?.search) {
      const regex = new RegExp(filter.search, 'i');
      query.$or = [{ name: regex }, { email: regex }, { companyName: regex }, { id: regex }];
    }
    const docs = await UserModel.find(query).sort({ createdAt: -1 }).skip(skip).limit(limit).lean();
    return docs as unknown as IUser[];
  }

  async count(filter?: IUserFilter): Promise<number> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.count(filter);
    }
    const query: Record<string, unknown> = {};
    if (filter?.role && filter.role !== 'all') {
      query.role = filter.role;
    }
    if (filter?.search) {
      const regex = new RegExp(filter.search, 'i');
      query.$or = [{ name: regex }, { email: regex }, { companyName: regex }, { id: regex }];
    }
    return UserModel.countDocuments(query);
  }

  async create(userData: Omit<IUser, 'id' | 'createdAt' | 'updatedAt'> & { id?: string }): Promise<IUser> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.create(userData);
    }
    const now = new Date();
    const id = userData.id || `usr_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
    const doc = await UserModel.create({
      id,
      email: userData.email.toLowerCase(),
      name: userData.name,
      passwordHash: userData.passwordHash,
      role: userData.role,
      companyName: userData.companyName,
      phone: userData.phone,
      avatarUrl: userData.avatarUrl,
      stripeCustomerId: userData.stripeCustomerId,
      createdAt: now,
      updatedAt: now,
    });
    return doc.toJSON() as unknown as IUser;
  }

  async update(id: string, data: Partial<IUser>, session?: ClientSession): Promise<IUser | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.update(id, data, session);
    }
    const doc = await UserModel.findOneAndUpdate(
      { id },
      { $set: { ...data, updatedAt: new Date() } },
      { new: true, ...(session ? { session } : {}) }
    ).lean();
    return doc ? (doc as unknown as IUser) : null;
  }

  async seedDefaultUsers(): Promise<void> {
    await this.fallbackRepo.seedDefaultUsers();

    if (!isDatabaseConnected()) {
      logger.info('🍃 MongoDB not connected yet; in-memory users seeded.');
      return;
    }

    const demoUser = await UserModel.findOne({ email: 'demo@payflow.io' });
    if (!demoUser) {
      const hash = hashPassword('password123');
      await UserModel.create({
        id: 'usr_pf_892348912',
        email: 'demo@payflow.io',
        name: 'Alex Morgan',
        passwordHash: hash,
        role: 'admin',
        companyName: 'Acme Payments Corp',
        avatarUrl:
          'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=256&q=80',
      });
      logger.info('🍃 [MongoDB Compass] Seeded default merchant admin: demo@payflow.io');
    }

    const adminUser = await UserModel.findOne({ email: 'admin@payflow.io' });
    if (!adminUser) {
      const hash = hashPassword('payflow2026');
      await UserModel.create({
        id: 'usr_pf_110293847',
        email: 'admin@payflow.io',
        name: 'Elena Rostova',
        passwordHash: hash,
        role: 'admin',
        companyName: 'Global Fintech Labs',
        avatarUrl:
          'https://images.unsplash.com/photo-1580489944761-15a19d654956?auto=format&fit=crop&w=256&q=80',
      });
      logger.info('🍃 [MongoDB Compass] Seeded default finance director: admin@payflow.io');
    }
  }
}

export const userRepository = new MongoUserRepository();
