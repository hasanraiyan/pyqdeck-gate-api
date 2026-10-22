import { isProduction } from '@/config/env';
import { closeDb, getDb } from '@/db/db';
import { migrate } from '@/db/migrate';
import { seed } from '@/db/seed';

/** `pnpm db:migrate` and `pnpm db:seed`. */
async function main() {
  const command = process.argv[2];
  if (command === 'seed' && isProduction && !process.argv.includes('--force')) {
    // The seed clears the content tables first.
    console.error('Refusing to seed in production. Pass --force if you really mean it.');
    process.exit(1);
  }
  const db = getDb();
  if (command === 'migrate') {
    const ran = await migrate(db);
    console.log(ran.length ? `Applied: ${ran.join(', ')}` : 'Nothing to apply');
  } else if (command === 'seed') {
    await seed(db);
    console.log('Seeded placeholder content');
  } else {
    console.error('Usage: tsx src/db/cli.ts <migrate|seed>');
    process.exitCode = 1;
  }
  await closeDb();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
