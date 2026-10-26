import { readFile } from 'node:fs/promises';
import path from 'node:path';

type UtApiType = typeof import('uploadthing/server', { with: { 'resolution-mode': 'import' } });
let utLib: UtApiType | undefined;
let utClient: InstanceType<UtApiType['UTApi']> | undefined;

export async function getUtApi() {
  if (!utClient) {
    const mod = (await import('uploadthing/server')) as UtApiType;
    utLib = mod;
    const token = process.env.UPLOADTHING_TOKEN?.replace(/^['"]|['"]$/g, '').trim();
    if (!token) {
      throw new Error(
        'UPLOADTHING_TOKEN is not set. Please define UPLOADTHING_TOKEN in your environment or .env file.',
      );
    }
    utClient = new mod.UTApi({ token });
  }
  return { utapi: utClient, UTFile: utLib!.UTFile };
}

export interface UploadAssetResult {
  key: string;
  url: string;
  ufsUrl: string;
  name: string;
  size: number;
}

function getMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    case '.gif':
      return 'image/gif';
    case '.pdf':
      return 'application/pdf';
    default:
      return 'application/octet-stream';
  }
}

/** Uploads a single image to UploadThing and returns its URL and key. */
export async function uploadAssetImage(
  fileOrBuffer: string | Buffer,
  filename: string,
): Promise<UploadAssetResult> {
  const { utapi, UTFile } = await getUtApi();
  const buffer = typeof fileOrBuffer === 'string' ? await readFile(fileOrBuffer) : fileOrBuffer;
  const mimeType = getMimeType(filename);
  const file = new UTFile([buffer], filename, { type: mimeType });

  const [res] = await utapi.uploadFiles([file]);
  if (res?.error) {
    throw new Error(`Upload failed for ${filename}: ${res.error.message}`);
  }
  if (!res?.data) {
    throw new Error(`Upload failed for ${filename}: no data returned from UploadThing`);
  }

  return {
    key: res.data.key,
    url: res.data.ufsUrl ?? res.data.url,
    ufsUrl: res.data.ufsUrl,
    name: res.data.name,
    size: res.data.size,
  };
}

export interface BatchItem {
  fileOrBuffer: string | Buffer;
  filename: string;
}

/** Uploads multiple images to UploadThing in a single batch request. */
export async function uploadAssetImagesBatch(
  items: BatchItem[],
): Promise<(UploadAssetResult | null)[]> {
  if (items.length === 0) return [];
  const { utapi, UTFile } = await getUtApi();

  const utFiles = await Promise.all(
    items.map(async (item) => {
      const buffer =
        typeof item.fileOrBuffer === 'string'
          ? await readFile(item.fileOrBuffer)
          : item.fileOrBuffer;
      const mimeType = getMimeType(item.filename);
      return new UTFile([buffer], item.filename, { type: mimeType });
    }),
  );

  const results = await utapi.uploadFiles(utFiles);
  return results.map((res, i) => {
    if (res?.error || !res?.data) {
      console.error(`Failed to upload ${items[i]?.filename}:`, res?.error?.message ?? 'unknown');
      return null;
    }
    return {
      key: res.data.key,
      url: res.data.ufsUrl ?? res.data.url,
      ufsUrl: res.data.ufsUrl,
      name: res.data.name,
      size: res.data.size,
    };
  });
}
