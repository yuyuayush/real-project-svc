/**
 * Comprehensive Database Seed Script with @faker-js/faker
 *
 * Purges previous products, variants, inventories, and categories,
 * then generates a rich, realistic e-commerce catalog featuring:
 * 1. Hierarchical Categories (Parent & Subcategories with real ObjectId references)
 * 2. Diverse Products (Simple & Variable types with category-specific attributes)
 * 3. Product Variants (Unique SKUs, attributes, barcodes, dimensions, weights)
 * 4. Authoritative Variant Inventories (stock on hand, availableQuantity virtual)
 * 5. Immutable Inventory Movement Ledger (Initial restock auditing)
 *
 * Usage:
 *   npm --prefix real-project-svc run db:seed
 *   or: tsx real-project-svc/src/scripts/seed-faker.ts
 */

import { faker } from '@faker-js/faker';
import mongoose, { Types } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import {
  CategoryModel,
  ProductModel,
  ProductVariantModel,
  InventoryModel,
  InventoryMovementModel,
} from '../models/index.js';

// High-resolution realistic product images mapped by department/category
const CATEGORY_IMAGE_PRESETS: Record<string, string[]> = {
  electronics: [
    'https://images.unsplash.com/photo-1546868871-7041f2a55e12?w=800&auto=format&fit=crop&q=80', // smartwatch
    'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?w=800&auto=format&fit=crop&q=80', // headphones
    'https://images.unsplash.com/photo-1593642632823-8f785ba67e45?w=800&auto=format&fit=crop&q=80', // laptop
    'https://images.unsplash.com/photo-1585060544812-6b45742d762f?w=800&auto=format&fit=crop&q=80', // smartphone
    'https://images.unsplash.com/photo-1526738549149-8e07eca6c147?w=800&auto=format&fit=crop&q=80', // wireless earbud
  ],
  computers: [
    'https://images.unsplash.com/photo-1517336714731-489689fd1ca8?w=800&auto=format&fit=crop&q=80', // macbook
    'https://images.unsplash.com/photo-1587829741301-dc798b83add3?w=800&auto=format&fit=crop&q=80', // mechanical keyboard
    'https://images.unsplash.com/photo-1527443224154-c4a3942d3acf?w=800&auto=format&fit=crop&q=80', // monitor
    'https://images.unsplash.com/photo-1618384887929-16ec33fab9ef?w=800&auto=format&fit=crop&q=80', // gaming mouse
  ],
  apparel: [
    'https://images.unsplash.com/photo-1521572267360-ee0c2909d518?w=800&auto=format&fit=crop&q=80', // t-shirt
    'https://images.unsplash.com/photo-1556905055-8f358a7a47b2?w=800&auto=format&fit=crop&q=80', // hoodie
    'https://images.unsplash.com/photo-1542291026-7eec264c27ff?w=800&auto=format&fit=crop&q=80', // sneakers
    'https://images.unsplash.com/photo-1576995853123-5a10305d93c0?w=800&auto=format&fit=crop&q=80', // denim jacket
  ],
  home: [
    'https://images.unsplash.com/photo-1583847268964-b28dc8f51f92?w=800&auto=format&fit=crop&q=80', // smart light
    'https://images.unsplash.com/photo-1584269600464-37b1b58a9fe7?w=800&auto=format&fit=crop&q=80', // coffee maker
    'https://images.unsplash.com/photo-1585659722983-3a675dabf23d?w=800&auto=format&fit=crop&q=80', // air purifier
    'https://images.unsplash.com/photo-1556911220-e15b29be8c8f?w=800&auto=format&fit=crop&q=80', // kettle
  ],
  audio: [
    'https://images.unsplash.com/photo-1545454675-3531b543be5d?w=800&auto=format&fit=crop&q=80', // speaker
    'https://images.unsplash.com/photo-1590658268037-6bf12165a8df?w=800&auto=format&fit=crop&q=80', // wireless earbud
    'https://images.unsplash.com/photo-1484704849700-f032a568e944?w=800&auto=format&fit=crop&q=80', // headphones studio
  ],
};

interface CategoryTemplate {
  name: string;
  slug: string;
  description: string;
  image: string;
  subcategories: Array<{
    name: string;
    slug: string;
    description: string;
    image: string;
    productKeywords: string[];
    attributeTemplates: Array<{ name: string; options: string[] }>;
  }>;
}

const CATEGORY_TEMPLATES: CategoryTemplate[] = [
  {
    name: 'Electronics & Gadgets',
    slug: 'electronics',
    description: 'High-performance smart devices, premium headphones, wearables, and cutting-edge audio gear.',
    image: 'https://images.unsplash.com/photo-1498049794561-7780e7231661?w=800&auto=format&fit=crop&q=80',
    subcategories: [
      {
        name: 'Smartphones & Mobile',
        slug: 'smartphones',
        description: 'Next-generation smartphones, tablets, and 5G cellular accessories.',
        image: 'https://images.unsplash.com/photo-1585060544812-6b45742d762f?w=800&auto=format&fit=crop&q=80',
        productKeywords: ['Pro Smartphone', 'Ultra 5G Phone', 'Max Tablet', 'OLED Fold Phone'],
        attributeTemplates: [
          { name: 'Storage', options: ['128GB', '256GB', '512GB'] },
          { name: 'Color', options: ['Titanium Black', 'Silver Frost', 'Midnight Blue'] },
        ],
      },
      {
        name: 'Audio & Headphones',
        slug: 'audio',
        description: 'Noise-cancelling wireless headphones, audiophile studio gear, and high-fidelity earbuds.',
        image: 'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?w=800&auto=format&fit=crop&q=80',
        productKeywords: ['Wireless ANC Headphones', 'Spatial Audio Earbuds', 'Studio Pro Monitor Headset'],
        attributeTemplates: [
          { name: 'Color', options: ['Matte Black', 'Arctic White', 'Deep Navy'] },
          { name: 'Edition', options: ['Standard', 'Pro Studio'] },
        ],
      },
      {
        name: 'Smart Wearables',
        slug: 'wearables',
        description: 'Fitness trackers, titanium smartwatches, and biometric activity monitors.',
        image: 'https://images.unsplash.com/photo-1546868871-7041f2a55e12?w=800&auto=format&fit=crop&q=80',
        productKeywords: ['GPS Smartwatch', 'Ultra Fitness Tracker', 'BioSensor Sports Band'],
        attributeTemplates: [
          { name: 'Band Size', options: ['40mm', '44mm', '48mm'] },
          { name: 'Band Color', options: ['Space Gray', 'Sport Orange', 'Obsidian'] },
        ],
      },
    ],
  },
  {
    name: 'Computers & Workspace',
    slug: 'computers',
    description: 'Workstation laptops, mechanical gaming keyboards, monitors, and productivity peripherals.',
    image: 'https://images.unsplash.com/photo-1517336714731-489689fd1ca8?w=800&auto=format&fit=crop&q=80',
    subcategories: [
      {
        name: 'Laptops & Ultrabooks',
        slug: 'laptops',
        description: 'Ultra-thin creator laptops, high-performance developer notebooks, and mobile workstations.',
        image: 'https://images.unsplash.com/photo-1593642632823-8f785ba67e45?w=800&auto=format&fit=crop&q=80',
        productKeywords: ['Pro Ultrabook', 'Creator Studio Laptop', 'Workstation Developer Edition'],
        attributeTemplates: [
          { name: 'RAM', options: ['16GB', '32GB', '64GB'] },
          { name: 'Storage', options: ['512GB SSD', '1TB NVMe', '2TB NVMe'] },
        ],
      },
      {
        name: 'Peripherals & Accessories',
        slug: 'peripherals',
        description: 'Custom mechanical keyboards, ergonomic wireless mice, and 4K displays.',
        image: 'https://images.unsplash.com/photo-1587829741301-dc798b83add3?w=800&auto=format&fit=crop&q=80',
        productKeywords: ['RGB Mechanical Keyboard', 'Precision Wireless Mouse', '4K USB-C Hub Dock'],
        attributeTemplates: [
          { name: 'Switch Type', options: ['Linear Red', 'Tactile Brown', 'Clicky Blue'] },
          { name: 'Color', options: ['Carbon Black', 'Chalk White'] },
        ],
      },
    ],
  },
  {
    name: 'Apparel & Streetwear',
    slug: 'clothing',
    description: 'High-density organic cotton tees, fleece hoodies, minimal outerwear, and performance shoes.',
    image: 'https://images.unsplash.com/photo-1521572267360-ee0c2909d518?w=800&auto=format&fit=crop&q=80',
    subcategories: [
      {
        name: 'Streetwear & Everyday',
        slug: 'streetwear',
        description: 'Heavyweight oversized crewnecks, minimal hoodies, and durable essentials.',
        image: 'https://images.unsplash.com/photo-1556905055-8f358a7a47b2?w=800&auto=format&fit=crop&q=80',
        productKeywords: ['Heavyweight Crewneck Tee', 'Oversized Fleece Hoodie', 'Tailored Chino Pant'],
        attributeTemplates: [
          { name: 'Size', options: ['Small', 'Medium', 'Large', 'X-Large'] },
          { name: 'Color', options: ['Washed Black', 'Heather Grey', 'Vintage Cream', 'Forest Olive'] },
        ],
      },
      {
        name: 'Footwear & Sneakers',
        slug: 'footwear',
        description: 'Modern lifestyle runners, cushioned trail sneakers, and high-grip athletic shoes.',
        image: 'https://images.unsplash.com/photo-1542291026-7eec264c27ff?w=800&auto=format&fit=crop&q=80',
        productKeywords: ['Cloudfoam Runner', 'Trail Grip Sneaker', 'Minimal Leather Low-Top'],
        attributeTemplates: [
          { name: 'Shoe Size', options: ['US 8', 'US 9', 'US 10', 'US 11', 'US 12'] },
          { name: 'Colorway', options: ['Core Black/White', 'Triple Black', 'Chalk/Gum'] },
        ],
      },
    ],
  },
  {
    name: 'Smart Home & Living',
    slug: 'home-living',
    description: 'Connected living essentials, automated smart illumination, and contemporary kitchen tech.',
    image: 'https://images.unsplash.com/photo-1583847268964-b28dc8f51f92?w=800&auto=format&fit=crop&q=80',
    subcategories: [
      {
        name: 'Smart Appliances',
        slug: 'smart-appliances',
        description: 'Automated espresso machines, app-controlled air purifiers, and voice-activated ambient tech.',
        image: 'https://images.unsplash.com/photo-1584269600464-37b1b58a9fe7?w=800&auto=format&fit=crop&q=80',
        productKeywords: ['Precision Espresso Machine', 'HEPA Smart Air Purifier', 'Thermal Vacuum Carafe'],
        attributeTemplates: [
          { name: 'Finish', options: ['Brushed Stainless', 'Matte Charcoal', 'Gloss White'] },
        ],
      },
    ],
  },
];

const BRANDS = [
  'ApexDigital',
  'NovaTech',
  'AeroWave',
  'ThreadCraft',
  'Solstice Labs',
  'KineticCore',
  'Vanguard Pro',
  'LuminaStyle',
  'ZenithAudio',
  'ChronosGear',
];

const BADGES = ['Best Seller', "Amazon's Choice", 'Top Rated', 'New Arrival', 'Limited Edition', ''];

export async function runFakerSeed(): Promise<void> {
  console.log('\n========================================================================');
  console.log('🌱 [FAKER SEED] Starting E-Commerce Database Catalog & Inventory Seeder');
  console.log('========================================================================\n');

  const connected = await connectDatabase();
  if (!connected) {
    console.error('❌ Failed to connect to MongoDB database.');
    process.exit(1);
  }

  try {
    // 1. Purge Previous Collections (Product, ProductVariant, Inventory, InventoryMovement, Category)
    // Note: Bypassing Mongoose pre-delete hook on immutable ledger using native collection driver
    console.log('🧹 1. Purging existing products, variants, inventories, and categories...');
    const db = mongoose.connection.db;
    let delMovementsCount = 0;
    let delInventoriesCount = 0;
    let delVariantsCount = 0;
    let delProductsCount = 0;
    let delCategoriesCount = 0;

    if (db) {
      const resM = await db.collection('inventorymovements').deleteMany({});
      delMovementsCount = resM.deletedCount;
      const resI = await db.collection('inventories').deleteMany({});
      delInventoriesCount = resI.deletedCount;
      const resV = await db.collection('productvariants').deleteMany({});
      delVariantsCount = resV.deletedCount;
      const resP = await db.collection('products').deleteMany({});
      delProductsCount = resP.deletedCount;
      const resC = await db.collection('categories').deleteMany({});
      delCategoriesCount = resC.deletedCount;
    }

    console.log(`   ✔ Removed ${delMovementsCount} inventory movement records`);
    console.log(`   ✔ Removed ${delInventoriesCount} inventory records`);
    console.log(`   ✔ Removed ${delVariantsCount} product variant records`);
    console.log(`   ✔ Removed ${delProductsCount} product records`);
    console.log(`   ✔ Removed ${delCategoriesCount} category records\n`);

    // 2. Seed Hierarchical Categories with Faker & Templates
    console.log('📁 2. Seeding Hierarchical Category Tree...');
    const categoryDocMap = new Map<string, Types.ObjectId>(); // slug -> _id
    const leafCategoryList: Array<{
      id: Types.ObjectId;
      slug: string;
      name: string;
      productKeywords: string[];
      attributeTemplates: Array<{ name: string; options: string[] }>;
    }> = [];

    for (const catTemplate of CATEGORY_TEMPLATES) {
      // Create Parent Category
      const parentDoc = await CategoryModel.create({
        name: catTemplate.name,
        slug: catTemplate.slug,
        description: catTemplate.description,
        parentCategory: null,
        image: catTemplate.image,
        status: 'ACTIVE',
        isDeleted: false,
      });
      categoryDocMap.set(catTemplate.slug, parentDoc._id);
      console.log(`   📂 Root Category: ${parentDoc.name} [/${parentDoc.slug}] (ID: ${parentDoc._id})`);

      // Create Child Subcategories referencing Parent ObjectId
      for (const sub of catTemplate.subcategories) {
        const subDoc = await CategoryModel.create({
          name: sub.name,
          slug: sub.slug,
          description: sub.description,
          parentCategory: parentDoc._id,
          image: sub.image,
          status: 'ACTIVE',
          isDeleted: false,
        });
        categoryDocMap.set(sub.slug, subDoc._id);
        leafCategoryList.push({
          id: subDoc._id,
          slug: sub.slug,
          name: sub.name,
          productKeywords: sub.productKeywords,
          attributeTemplates: sub.attributeTemplates,
        });
        console.log(`      └─ Subcategory: ${subDoc.name} [/${subDoc.slug}] -> Parent: ${parentDoc.name}`);
      }
    }

    console.log(`\n📦 3. Generating Rich Products, Variants & Inventories via @faker-js/faker...`);

    let totalProductsCreated = 0;
    let totalVariantsCreated = 0;
    let totalInventoryUnits = 0;

    // 3. For each subcategory, create 2-4 realistic products
    for (const leafCat of leafCategoryList) {
      for (let k = 0; k < leafCat.productKeywords.length; k++) {
        const keyword = leafCat.productKeywords[k];
        const brand = faker.helpers.arrayElement(BRANDS);
        const productName = `${brand} ${keyword}`;
        const baseSlug = `${brand.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${keyword.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${faker.string.alphanumeric(4).toLowerCase()}`;
        const productId = `prod_${faker.string.alphanumeric(10)}`;

        const isVariable = leafCat.attributeTemplates.length > 0 && Math.random() > 0.15; // 85% variable
        const productType = isVariable ? 'VARIABLE' : 'SIMPLE';

        // Select suitable preset images or fallback
        const presetKey = leafCat.slug.includes('audio')
          ? 'audio'
          : leafCat.slug.includes('smart') || leafCat.slug.includes('wear')
          ? 'electronics'
          : leafCat.slug.includes('laptop') || leafCat.slug.includes('periph')
          ? 'computers'
          : leafCat.slug.includes('street') || leafCat.slug.includes('foot')
          ? 'apparel'
          : 'home';
        const imagePool = CATEGORY_IMAGE_PRESETS[presetKey] || CATEGORY_IMAGE_PRESETS.electronics;
        const mainImage = imagePool[k % imagePool.length];
        const additionalImages = [mainImage, ...imagePool.filter((img) => img !== mainImage).slice(0, 2)];

        // Price in cents (e.g., $29.99 to $999.00)
        const basePrice = faker.helpers.arrayElement([
          2499, 3999, 4999, 7999, 9999, 14999, 19999, 29999, 34999, 49999, 79999, 99999, 129999,
        ]);
        const compareAtPrice = Math.round(basePrice * faker.number.float({ min: 1.15, max: 1.35 }));

        // Generate product features
        const features = [
          `${faker.commerce.productAdjective()} grade aerospace architecture`,
          `Enhanced with ${faker.company.buzzPhrase()}`,
          `Integrated high-speed ultra low latency connectivity`,
          `Includes comprehensive ${faker.number.int({ min: 1, max: 3 })}-year manufacturer replacement warranty`,
        ];

        // Format category attributes
        const productAttributes = leafCat.attributeTemplates.map((tmpl) => ({
          name: tmpl.name,
          values: tmpl.options,
        }));

        // Insert Product into MongoDB
        const productDoc = await ProductModel.create({
          id: productId,
          name: productName,
          slug: baseSlug,
          shortDescription: faker.commerce.productDescription().split('.')[0] + '.',
          description: `${faker.commerce.productDescription()} Engineered by ${brand} for supreme durability, ergonomic comfort, and performance.`,
          category: leafCat.id,
          brand,
          images: additionalImages,
          productType,
          status: 'ACTIVE',
          isDeleted: false,
          attributes: productAttributes,

          // Legacy fields for backward compatibility
          price: basePrice,
          originalPrice: compareAtPrice,
          rating: Number((Math.random() * 0.8 + 4.2).toFixed(1)),
          reviewCount: faker.number.int({ min: 24, max: 3850 }),
          badge: faker.helpers.arrayElement(BADGES),
          features,
          imageUrl: mainImage,
          inStock: true,
          stockCount: 0, // will sum variants below
          deliveryDate: faker.helpers.arrayElement(['FREE delivery Tomorrow', 'FREE delivery in 2 days']),
          tagline: faker.company.catchPhrase(),
        });

        totalProductsCreated++;

        // 4. Generate Product Variants & Inventories
        const variantsToCreate: Array<{
          sku: string;
          title: string;
          attributes: Record<string, string>;
          price: number;
          compareAtPrice: number;
          initialStock: number;
          isDefault: boolean;
        }> = [];

        if (!isVariable) {
          // SIMPLE Product -> Exactly 1 Default Variant
          const uniqueSku = `${brand.slice(0, 3).toUpperCase()}-${leafCat.slug.slice(0, 3).toUpperCase()}-${faker.string.alphanumeric(6).toUpperCase()}-DEF`;
          variantsToCreate.push({
            sku: uniqueSku,
            title: `${productName} - Standard Edition`,
            attributes: {},
            price: basePrice,
            compareAtPrice,
            initialStock: faker.number.int({ min: 35, max: 120 }),
            isDefault: true,
          });
        } else {
          // VARIABLE Product -> Multiple Combinations
          const primaryAttr = leafCat.attributeTemplates[0];
          const secondaryAttr = leafCat.attributeTemplates[1];

          if (primaryAttr && secondaryAttr) {
            // Pick up to 2 options from primary and 2 from secondary to create 3-4 variants
            const pOptions = primaryAttr.options.slice(0, 2);
            const sOptions = secondaryAttr.options.slice(0, 2);

            let isFirst = true;
            for (const pOpt of pOptions) {
              for (const sOpt of sOptions) {
                const skuCode = `${brand.slice(0, 3).toUpperCase()}-${pOpt.slice(0, 3).toUpperCase()}-${sOpt.slice(0, 3).toUpperCase()}-${faker.string.alphanumeric(5).toUpperCase()}`;
                const variantPrice = basePrice + (pOpt.includes('256') || pOpt.includes('32') || pOpt.includes('Large') ? 5000 : 0);
                variantsToCreate.push({
                  sku: skuCode,
                  title: `${productName} (${pOpt}, ${sOpt})`,
                  attributes: {
                    [primaryAttr.name.toLowerCase()]: pOpt,
                    [secondaryAttr.name.toLowerCase()]: sOpt,
                  },
                  price: variantPrice,
                  compareAtPrice: Math.round(variantPrice * 1.25),
                  initialStock: faker.number.int({ min: 15, max: 90 }),
                  isDefault: isFirst,
                });
                isFirst = false;
              }
            }
          } else if (primaryAttr) {
            // Single attribute (e.g. Size or Finish)
            let isFirst = true;
            for (const pOpt of primaryAttr.options.slice(0, 3)) {
              const skuCode = `${brand.slice(0, 3).toUpperCase()}-${pOpt.slice(0, 4).toUpperCase()}-${faker.string.alphanumeric(5).toUpperCase()}`;
              variantsToCreate.push({
                sku: skuCode,
                title: `${productName} - ${pOpt}`,
                attributes: { [primaryAttr.name.toLowerCase()]: pOpt },
                price: basePrice,
                compareAtPrice,
                initialStock: faker.number.int({ min: 20, max: 100 }),
                isDefault: isFirst,
              });
              isFirst = false;
            }
          }
        }

        let productTotalStock = 0;

        // Insert Variants and Authoritative Inventories
        for (const vDef of variantsToCreate) {
          const variantId = `var_${faker.string.alphanumeric(12).toLowerCase()}`;

          const variantDoc = await ProductVariantModel.create({
            id: variantId,
            product: productDoc._id,
            productId: productDoc.id,
            sku: vDef.sku,
            title: vDef.title,
            attributes: vDef.attributes,
            price: vDef.price,
            compareAtPrice: vDef.compareAtPrice,
            currency: 'USD',
            barcode: faker.string.numeric(12),
            weight: faker.number.int({ min: 120, max: 1800 }),
            dimensions: {
              length: faker.number.int({ min: 10, max: 40 }),
              width: faker.number.int({ min: 8, max: 30 }),
              height: faker.number.int({ min: 2, max: 15 }),
              unit: 'cm',
            },
            images: [mainImage],
            status: 'ACTIVE',
            isDefault: vDef.isDefault,
          });

          totalVariantsCreated++;
          productTotalStock += vDef.initialStock;

          // 5. Create Independent Authoritative Inventory Record
          const invId = `inv_${variantDoc.sku.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${faker.string.alphanumeric(4).toLowerCase()}`;
          const inventoryDoc = await InventoryModel.create({
            id: invId,
            variant: variantDoc._id,
            variantId: variantDoc.id,
            productId: productDoc.id,
            sku: variantDoc.sku,
            quantityOnHand: vDef.initialStock,
            quantityReserved: 0,
            quantityCommitted: 0,
            lowStockThreshold: 5,
            isActive: true,
          });

          totalInventoryUnits += vDef.initialStock;

          // 6. Record Initial Stock Inward Movement in Audit Ledger
          await InventoryMovementModel.create({
            id: uuidv4(),
            inventory: inventoryDoc._id,
            variantId: variantDoc.id,
            productId: productDoc.id,
            sku: variantDoc.sku,
            operationId: `seed_${variantDoc.sku}_${Date.now()}`,
            type: 'STOCK_RECEIVED',
            movementType: 'STOCK_RECEIVED',
            quantity: vDef.initialStock,
            referenceType: 'RESTOCK',
            referenceId: 'FAKER_CATALOG_SEED',
            idempotencyKey: `init_faker_${variantDoc.sku}`,
            previousOnHand: 0,
            newOnHand: vDef.initialStock,
            previousReserved: 0,
            newReserved: 0,
            previousCommitted: 0,
            newCommitted: 0,
            reason: 'Initial warehouse stock receipt via Faker Seed',
            performedBy: 'Automated Catalog Seeder',
          });
        }

        // Update product document total stock count for fast catalog queries
        await ProductModel.updateOne(
          { _id: productDoc._id },
          { $set: { stockCount: productTotalStock, inStock: productTotalStock > 0 } }
        );

        console.log(
          `   ✨ Product: ${productDoc.name.padEnd(42)} | Type: ${productType.padEnd(8)} | Variants: ${variantsToCreate.length} | Stock: ${productTotalStock}`
        );
      }
    }

    console.log('\n========================================================================');
    console.log('🎉 FAKER CATALOG SEEDING COMPLETED SUCCESSFULLY!');
    console.log('========================================================================');
    console.log(`📁 Hierarchical Categories Created : ${categoryDocMap.size}`);
    console.log(`📦 Total Products Created          : ${totalProductsCreated}`);
    console.log(`🏷️  Total Product Variants Created   : ${totalVariantsCreated}`);
    console.log(`📊 Total Inventory Units Seeded    : ${totalInventoryUnits}`);
    console.log('========================================================================\n');
  } catch (error) {
    console.error('❌ Fatal error during faker catalog seeding:', error);
    throw error;
  } finally {
    await disconnectDatabase();
    console.log('🔒 Database connection cleanly closed.\n');
  }
}

// Auto-run if executed directly
if (process.argv[1]?.includes('seed-faker')) {
  runFakerSeed().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
