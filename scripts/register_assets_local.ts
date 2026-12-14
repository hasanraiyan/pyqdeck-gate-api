/**
 * Batch-register verified local assets in public/images/ and content/assets.json
 * without uploading to UploadThing yet (run `pnpm gate assets:upload` after Phase 1).
 *
 * Usage:
 *   npx tsx scripts/register_assets_local.ts <manifest.json>
 *
 * manifest.json: [{ "id": "ee2026_q02", "file": "work/crops/ee2026_q02.png", "altText": "..." }]
 */
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { addAsset } from '../src/cli/ops';

async function main() {
  const manifestPath = process.argv[2];
  if (!manifestPath) {
    console.error('Usage: npx tsx scripts/register_assets_local.ts <manifest.json>');
    process.exit(1);
  }
  const items = JSON.parse(await readFile(manifestPath, 'utf8')) as {
    id: string;
    file: string;
    altText: string;
  }[];
  const root = path.resolve('content');
  const publicDir = path.resolve('public');
  for (const item of items) {
    await addAsset(root, publicDir, item.id, item.file, {
      altText: item.altText,
      upload: false,
    });
  }
  console.log(`Registered ${items.length} assets locally from ${manifestPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
