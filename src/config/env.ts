import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { z } from 'zod';

// Load .env relative to current working directory and relative to real-project-svc
dotenv.config();
try {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const envPath = path.resolve(currentDir, '../../.env');
  dotenv.config({ path: envPath });
} catch {
  // Ignore in bundled environments
}

const envSchema = z.object({
  PORT: z.coerce.number().default(5000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  APP_URL: z.string().url().default('http://localhost:5000'),
  CLIENT_URL: z.string().url().default('http://localhost:5000'),
  
  // Stripe
  STRIPE_SECRET_KEY: z.string().default('sk_test_placeholder'),
  STRIPE_PUBLISHABLE_KEY: z.string().default('pk_test_placeholder'),
  STRIPE_WEBHOOK_SECRET: z.string().default('whsec_placeholder'),
  STRIPE_CURRENCY: z.string().default('usd'),
  
  // Resend
  RESEND_API_KEY: z.string().default('re_placeholder'),
  EMAIL_FROM: z.string().default('Store Orders <onboarding@resend.dev>'),
  SUPPORT_EMAIL: z.string().email().default('support@example.com'),
  STORE_NAME: z.string().default('PrimeStore Direct'),

  // Database
  MONGODB_URI: z.string().default('mongodb://127.0.0.1:27017/payment-gateway'),

  // Authentication & Security Salt
  AUTH_SALT: z.string().default('payflow_system_salt_sec_9831728347102938'),

  // Email & Background Queue (AWS SES & Redis)
  SES_SENDER: z.string().email().default('ayushnegi1912@gmail.com'),
  REDIS_URL: z.string().default('redis://default:dlBCojU8I5mRdc61NupTpQIbzj6PENYk@redis-11724.c80.us-east-1-2.ec2.cloud.redislabs.com:11724'),
  QUEUE_NAME: z.string().default('mailQueue'),
  QUEUE_CONCURRENCY: z.coerce.number().default(5),
  QUEUE_MAX_ATTEMPTS: z.coerce.number().default(3),
  QUEUE_BACKOFF_DELAY_MS: z.coerce.number().default(2000),
  RUN_WORKERS_IN_PROCESS: z.coerce.boolean().default(true),

  // Invoices & Seller Details
  SELLER_COMPANY_NAME: z.string().default('PrimeStore Direct Inc.'),
  SELLER_TAX_ID: z.string().default('US-EIN-98-7654321'),
  SELLER_EMAIL: z.string().email().default('billing@primestore.com'),
  SELLER_PHONE: z.string().default('+1 (555) 234-5678'),
  SELLER_ADDRESS_LINE1: z.string().default('100 Market Street, Suite 400'),
  SELLER_ADDRESS_LINE2: z.string().default(''),
  SELLER_ADDRESS_CITY: z.string().default('San Francisco'),
  SELLER_ADDRESS_STATE: z.string().default('CA'),
  SELLER_ADDRESS_POSTAL_CODE: z.string().default('94105'),
  SELLER_ADDRESS_COUNTRY: z.string().default('US'),
  INVOICE_STORAGE_DIR: z.string().default('./storage/invoices'),
  INVOICE_PREFIX: z.string().default('INV'),
  CREDIT_NOTE_PREFIX: z.string().default('CRN'),

  // Mux Video & Analytics
  MUX_ENV_KEY: z.string().default('n5g1fmtpbd2qcpps16s77jbki'),
  MUX_PLAYBACK_ID: z.string().default('DS00Spx1CV902MCtPfoK00GlZxecNxW02f'),
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  console.error('❌ Invalid environment variables:', parsedEnv.error.format());
  process.exit(1);
}

export const env = {
  ...parsedEnv.data,
  isMockStripe:
    !parsedEnv.data.STRIPE_SECRET_KEY ||
    parsedEnv.data.STRIPE_SECRET_KEY.includes('placeholder') ||
    parsedEnv.data.STRIPE_SECRET_KEY.startsWith('sk_test_placeholder'),
  isMockResend:
    !parsedEnv.data.RESEND_API_KEY ||
    parsedEnv.data.RESEND_API_KEY.includes('placeholder') ||
    parsedEnv.data.RESEND_API_KEY.startsWith('re_placeholder'),
};

export type EnvConfig = typeof env;
