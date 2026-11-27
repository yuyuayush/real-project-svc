import mongoose from 'mongoose';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), 'real-project-svc/.env') });

async function fixIndexes() {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/payment-gateway';
  await mongoose.connect(uri);

  const collection = mongoose.connection.collection('orders');

  console.log('Dropping old customer.customerId_1_idempotencyKey_1...');
  try {
    await collection.dropIndex('customer.customerId_1_idempotencyKey_1');
    console.log('Successfully dropped old index');
  } catch (err: any) {
    console.log('Drop error (might not exist):', err.message);
  }

  console.log('Creating new customer.customerId_1_idempotencyKey_1 with partialFilterExpression...');
  await collection.createIndex(
    { 'customer.customerId': 1, idempotencyKey: 1 },
    {
      unique: true,
      partialFilterExpression: {
        'customer.customerId': { $type: 'string' },
        idempotencyKey: { $type: 'string' },
      },
    }
  );
  console.log('Created new idempotency index!');

  console.log('Re-checking cartFingerprint index...');
  try {
    await collection.dropIndex('customer.customerId_1_cartFingerprint_1');
  } catch {}
  await collection.createIndex(
    { 'customer.customerId': 1, cartFingerprint: 1 },
    {
      unique: true,
      partialFilterExpression: {
        status: 'PENDING',
        cartFingerprint: { $type: 'string' },
        'customer.customerId': { $type: 'string' },
      },
    }
  );
  console.log('Created new cartFingerprint unique index!');

  await mongoose.disconnect();
}

fixIndexes().catch(console.error);
