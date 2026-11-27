import { connectDatabase, disconnectDatabase } from '../config/database.js';
import {
  CategoryModel,
  ProductModel,
  ProductVariantModel,
  InventoryModel,
  InventoryMovementModel,
} from '../models/index.js';

async function verify() {
  await connectDatabase();
  const catCount = await CategoryModel.countDocuments();
  const prodCount = await ProductModel.countDocuments();
  const varCount = await ProductVariantModel.countDocuments();
  const invCount = await InventoryModel.countDocuments();
  const movCount = await InventoryMovementModel.countDocuments();

  console.log('\n📊 SEED VERIFICATION RESULTS:');
  console.log('---------------------------------------------');
  console.log(`Categories in DB: ${catCount}`);
  console.log(`Products in DB:   ${prodCount}`);
  console.log(`Variants in DB:   ${varCount}`);
  console.log(`Inventories in DB: ${invCount}`);
  console.log(`Movements in DB:  ${movCount}`);

  const sampleProd = await ProductModel.findOne().populate('category');
  const catName = (sampleProd?.category as any)?.name || 'N/A';
  console.log('\nSample Product:');
  console.log(`- Name:       ${sampleProd?.name}`);
  console.log(`- Category:   ${catName}`);
  console.log(`- Type:       ${sampleProd?.productType}`);
  console.log(`- Total Stock:${sampleProd?.stockCount}`);

  const sampleVariant = await ProductVariantModel.findOne({ product: sampleProd?._id });
  console.log('\nSample Product Variant:');
  console.log(`- Title:      ${sampleVariant?.title}`);
  console.log(`- SKU:        ${sampleVariant?.sku}`);
  console.log(`- Price:      $${((sampleVariant?.price || 0) / 100).toFixed(2)}`);
  console.log(`- Attributes: ${JSON.stringify(sampleVariant?.attributes)}`);

  const sampleInv = await InventoryModel.findOne({ variant: sampleVariant?._id });
  console.log('\nSample Inventory:');
  console.log(`- SKU:        ${sampleInv?.sku}`);
  console.log(`- On Hand:    ${sampleInv?.quantityOnHand}`);
  console.log(`- Reserved:   ${sampleInv?.quantityReserved}`);
  console.log(`- Available:  ${sampleInv?.availableQuantity}`);

  await disconnectDatabase();
}

verify().catch(console.error);
