import { loadConfig, loadRootEnvFile, redactDatabaseUrl } from '@gcu/shared/server';
import { createDb } from '../client.js';
import { seedDatabase } from '../seed.js';

loadRootEnvFile();
const config = loadConfig();
const db = createDb(config.databaseUrl);
try {
  const summary = await seedDatabase(db);
  process.stdout.write(`Seeded ${redactDatabaseUrl(config.databaseUrl)}: ${JSON.stringify(summary)}\n`);
} finally {
  await db.$disconnect();
}
