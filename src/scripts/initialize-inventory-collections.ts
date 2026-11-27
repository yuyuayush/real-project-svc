/**
 * Database Initialization Script: Inventory & Product Catalog Collections
 *
 * Explicitly provisions MongoDB collections and compiles authoritative indexes
 * for:
 * 1. categories
 * 2. products
 * 3. productvariants
 * 4. inventories
 * 5. inventoryreservations
 * 6. inventorymovements
 *
 * Command: npm run db:init:inventory
 */

import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { logger } from '../config/logger.js';
import {
  CategoryModel,
  ProductModel,
  ProductVariantModel,
  InventoryModel,
  InventoryReservationModel,
  InventoryMovementModel,
  INVENTORY_MODELS,
} from '../models/index.js';

interface CollectionReport {
  name: string;
  model: string;
  status: 'CREATED' | 'EXISTING';
  indexes: string[];
  documentCount: number;
}

async function initializeCollections(): Promise<void> {
  console.log('\n================================================================');
  console.log('🚀 [DB INIT] Initializing E-Commerce & Inventory Collections...');
  console.log('================================================================\n');

  const connected = await connectDatabase();
  if (!connected || !mongoose.connection.db) {
    console.error('❌ Failed to establish connection to MongoDB. Aborting initialization.');
    process.exit(1);
  }

  const db = mongoose.connection.db;
  const reports: CollectionReport[] = [];

  try {
    // 1. Fetch currently existing collections in the target database
    const existingCollectionList = await db.listCollections().toArray();
    const existingNames = new Set(existingCollectionList.map((c) => c.name));

    console.log(`📡 Current Database: "${db.databaseName}"`);
    console.log(`📋 Found ${existingNames.size} existing collections in MongoDB.\n`);

    // 2. Iterate through authoritative inventory models
    for (const item of INVENTORY_MODELS) {
      const { name: modelName, model, collection: collectionName } = item;
      let status: 'CREATED' | 'EXISTING' = 'EXISTING';

      // Check if collection exists
      if (!existingNames.has(collectionName)) {
        console.log(`⚙️ Creating missing collection: "${collectionName}"...`);
        await db.createCollection(collectionName);
        status = 'CREATED';
      } else {
        console.log(`ℹ️ Collection already exists: "${collectionName}"`);
      }

      // Ensure indexes are built
      console.log(`🔍 Building indexes for ${modelName} on "${collectionName}"...`);
      await model.createIndexes();

      // Retrieve verified indexes
      const indexes = await model.collection.indexes();
      const indexNames = indexes.map((idx: any) => {
        const keys = Object.entries(idx.key)
          .map(([k, v]) => `${k}:${v}`)
          .join(', ');
        return `${idx.name} (${keys})`;
      });

      const count = await model.countDocuments();

      reports.push({
        name: collectionName,
        model: modelName,
        status,
        indexes: indexNames,
        documentCount: count,
      });

      console.log(`✅ ${modelName} (${collectionName}) verified with ${indexes.length} indexes.\n`);
    }

    // 3. Print Comprehensive Verification Report
    console.log('\n================================================================');
    console.log('📊 DATABASE INITIALIZATION SUMMARY REPORT');
    console.log('================================================================');

    for (const report of reports) {
      console.log(`\n• Collection: "${report.name}" [Model: ${report.model}]`);
      console.log(`  - Status:         ${report.status}`);
      console.log(`  - Existing Docs:  ${report.documentCount}`);
      console.log(`  - Total Indexes:  ${report.indexes.length}`);
      console.log('  - Index Details:');
      for (const idx of report.indexes) {
        console.log(`      * ${idx}`);
      }
    }

    console.log('\n================================================================');
    console.log('🎉 ALL 6 INVENTORY COLLECTIONS SUCCESSFULLY INITIALIZED & VERIFIED!');
    console.log('================================================================\n');
  } catch (error) {
    console.error('❌ Error during collection initialization:', error);
    throw error;
  } finally {
    await disconnectDatabase();
    console.log('🔒 Database connection closed safely.\n');
  }
}

// Execute directly if run as main script
initializeCollections().catch((err) => {
  console.error('Fatal initialization error:', err);
  process.exit(1);
});
