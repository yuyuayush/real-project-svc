/**
 * Forwarding seed script to run comprehensive Faker-based catalog & inventory seeder
 */
import { runFakerSeed } from './seed-faker.js';

runFakerSeed().catch((err) => {
  console.error('Fatal seed script error:', err);
  process.exit(1);
});
