import { connectDatabase, disconnectDatabase, isDatabaseConnected } from '../config/database.js';
import { UserModel } from '../models/user.schema.js';
import { userRepository } from '../repositories/user.repository.js';

async function main() {
  await connectDatabase();
  await userRepository.seedDefaultUsers();

  console.log('MongoDB Connected:', isDatabaseConnected());

  let users: any[] = [];
  if (isDatabaseConnected()) {
    users = await UserModel.find().select('id email name role companyName stripeCustomerId createdAt').lean();
  }

  console.log('--- USER SUMMARY ---');
  console.log('Total Users:', users.length);
  console.log('Users:');
  users.forEach((u, i) => {
    console.log(`${i + 1}. [${u.role?.toUpperCase() || 'USER'}] ${u.name} <${u.email}> - Company: ${u.companyName || 'N/A'} (ID: ${u.id})`);
  });

  await disconnectDatabase();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
