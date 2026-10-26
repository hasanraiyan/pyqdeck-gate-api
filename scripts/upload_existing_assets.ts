import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { env } from '../src/config/env';
import { getUtApi, uploadAssetImagesBatch } from '../src/cli/uploadthing';
import { getDb, closeDb } from '../src/db/db';

interface AssetEntry {
  id: string;
  url: string;
  width?: number;
  height?: number;
  altText?: string;
}

async function main() {
  if (!env.UPLOADTHING_TOKEN) {
    console.error('Error: UPLOADTHING_TOKEN is not configured in .env');
    process.exit(1);
  }

  const assetsFile = path.resolve('content', 'assets.json');
  const raw = await readFile(assetsFile, 'utf8');
  const assets: AssetEntry[] = JSON.parse(raw);

  const pending: { asset: AssetEntry; filePath: string; filename: string }[] = [];

  for (const a of assets) {
    // If already hosted on UploadThing or other HTTPS CDN, skip
    if (a.url.startsWith('http://') || a.url.startsWith('https://')) {
      continue;
    }
    const relativePath = a.url.replace(/^\/static\//, '');
    const fullPath = path.resolve('public', relativePath);
    if (!existsSync(fullPath)) {
      console.warn(`[Skip] File not found for asset ${a.id}: ${fullPath}`);
      continue;
    }
    const filename = path.basename(fullPath);
    pending.push({ asset: a, filePath: fullPath, filename });
  }

  console.log(`Total assets in assets.json: ${assets.length}`);
  console.log(`Assets requiring upload to UploadThing: ${pending.length}`);

  if (pending.length === 0) {
    console.log('All assets are already hosted on UploadThing!');
    return;
  }

  const BATCH_SIZE = 10;
  const totalBatches = Math.ceil(pending.length / BATCH_SIZE);
  let totalUploaded = 0;
  let totalFailed = 0;

  for (let b = 0; b < totalBatches; b++) {
    const start = b * BATCH_SIZE;
    const end = Math.min(start + BATCH_SIZE, pending.length);
    const batch = pending.slice(start, end);

    console.log(`[Batch ${b + 1}/${totalBatches}] Uploading ${batch.length} files (${start + 1}-${end} of ${pending.length})...`);

    const items = await Promise.all(
      batch.map(async (item) => ({
        fileOrBuffer: await readFile(item.filePath),
        filename: item.filename,
      })),
    );

    try {
      const results = await uploadAssetImagesBatch(items);

      for (let i = 0; i < batch.length; i++) {
        const item = batch[i]!;
        const res = results[i];
        if (res && res.ufsUrl) {
          item.asset.url = res.ufsUrl;
          totalUploaded++;
        } else {
          console.error(`Failed to upload ${item.asset.id} (${item.filename})`);
          totalFailed++;
        }
      }

      // Persist progress to content/assets.json after each batch
      await writeFile(assetsFile, `${JSON.stringify(assets, null, 2)}\n`);
    } catch (batchErr) {
      console.error(`Error in batch ${b + 1}:`, batchErr);
      totalFailed += batch.length;
    }

    // Small delay between batches to be gentle on network
    if (b + 1 < totalBatches) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  console.log('\n--- Upload Completed ---');
  console.log(`Successfully uploaded: ${totalUploaded}`);
  console.log(`Failed: ${totalFailed}`);

  // Now sync updated URLs to the database
  if (process.env.DATABASE_URL) {
    console.log('\nSyncing updated asset URLs to Neon database...');
    try {
      const db = getDb();
      let dbUpdated = 0;
      for (const a of assets) {
        if (a.url.startsWith('https://')) {
          await db.query(
            `UPDATE assets SET url = $1 WHERE id = $2`,
            [a.url, a.id],
          );
          dbUpdated++;
        }
      }
      console.log(`Updated ${dbUpdated} asset URLs in the database.`);
      await closeDb();
    } catch (dbErr) {
      console.error('Failed to update database assets:', dbErr);
    }
  }

  console.log('Done!');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
