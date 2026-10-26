import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

// mupdf ships as an ES module, so it is loaded when first needed.
type Mupdf = typeof import('mupdf', { with: { 'resolution-mode': 'import' } });
let lib: Mupdf | undefined;
async function mupdf(): Promise<Mupdf> {
  lib ??= await import('mupdf');
  return lib;
}

export async function ensurePdfFile(fileOrUrl: string, defaultDir = 'work'): Promise<string> {
  if (/^https?:\/\//i.test(fileOrUrl)) {
    const filename = path.basename(new URL(fileOrUrl).pathname) || 'document.pdf';
    const out = path.join(defaultDir, filename);
    await downloadPdf(fileOrUrl, out);
    return out;
  }
  return fileOrUrl;
}

async function open(file: string) {
  const localFile = await ensurePdfFile(file);
  const m = await mupdf();
  const doc = m.Document.openDocument(await readFile(localFile), 'application/pdf');
  return { m, doc, file: localFile };
}

/** "1-3,7" to [1,2,3,7]. Pages are numbered from 1. */
export function parsePages(spec: string | undefined, count: number): number[] {
  if (!spec) return Array.from({ length: count }, (_, i) => i + 1);
  const pages = new Set<number>();
  for (const part of spec.split(',')) {
    const [a, b] = part.split('-').map((x) => Number(x.trim()));
    if (!a || Number.isNaN(a) || (b !== undefined && Number.isNaN(b)))
      throw new Error(`Bad page list "${spec}"`);
    for (let p = a; p <= (b ?? a); p++) {
      if (p < 1 || p > count) throw new Error(`Page ${p} is outside 1-${count}`);
      pages.add(p);
    }
  }
  return [...pages].sort((x, y) => x - y);
}

export async function downloadPdf(url: string, out: string) {
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 pyqdeck-gate-tools' } });
  if (!res.ok) throw new Error(`Download failed: ${res.status} ${res.statusText}`);
  await mkdir(path.dirname(out), { recursive: true });
  const bytes = Buffer.from(await res.arrayBuffer());
  await writeFile(out, bytes);
  return { file: out, bytes: bytes.length };
}

export async function pdfInfo(file: string) {
  const { doc } = await open(file);
  const pages = [];
  for (let i = 0; i < doc.countPages(); i++) {
    const [x0, y0, x1, y1] = doc.loadPage(i).getBounds();
    pages.push({ page: i + 1, width: Math.round(x1 - x0), height: Math.round(y1 - y0) });
  }
  return { pages: pages.length, sizes: pages };
}

/** The text of the given pages. Scanned pages come back empty: look at them with `pdf image`. */
export async function pdfText(file: string, pagesSpec?: string) {
  const { doc } = await open(file);
  const out: { page: number; text: string }[] = [];
  for (const p of parsePages(pagesSpec, doc.countPages())) {
    const text = doc
      .loadPage(p - 1)
      .toStructuredText('preserve-whitespace')
      .asText();
    out.push({ page: p, text: text.trimEnd() });
  }
  return out;
}

export interface ImageOptions {
  page: number;
  /** x0,y0,x1,y1 in PDF points, measured from the top-left of the page. */
  clip?: [number, number, number, number];
  scale?: number;
  out: string;
}

/** Renders a page, or a rectangle of it, to a PNG. Returns the size in pixels. */
export async function pdfImage(file: string, o: ImageOptions) {
  const { m, doc } = await open(file);
  if (o.page < 1 || o.page > doc.countPages())
    throw new Error(`Page ${o.page} is outside 1-${doc.countPages()}`);
  const page = doc.loadPage(o.page - 1);
  const [bx0, by0, bx1, by1] = page.getBounds();
  const [x0, y0, x1, y1] = o.clip ?? [bx0, by0, bx1, by1];
  const scale = o.scale ?? 2;
  if (x1 <= x0 || y1 <= y0) throw new Error('The clip rectangle is empty');

  // Render the whole page (the library's own, correct orientation), then copy out the rectangle.
  const full = page.toPixmap(m.Matrix.scale(scale, scale), m.ColorSpace.DeviceRGB, false, true);
  const px0 = Math.max(0, Math.floor((x0 - bx0) * scale));
  const py0 = Math.max(0, Math.floor((y0 - by0) * scale));
  const px1 = Math.min(full.getWidth(), Math.ceil((x1 - bx0) * scale));
  const py1 = Math.min(full.getHeight(), Math.ceil((y1 - by0) * scale));
  const width = px1 - px0;
  const height = py1 - py0;
  if (width <= 0 || height <= 0) throw new Error('The clip rectangle is outside the page');

  const pixmap = new m.Pixmap(m.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  const from = full.getPixels();
  const to = pixmap.getPixels();
  const n = full.getNumberOfComponents();
  for (let row = 0; row < height; row++) {
    const src = (py0 + row) * full.getStride() + px0 * n;
    to.set(from.subarray(src, src + width * n), row * pixmap.getStride());
  }

  await mkdir(path.dirname(o.out), { recursive: true });
  await writeFile(o.out, pixmap.asPNG());
  return { file: o.out, width, height };
}

export async function imageCrop(
  file: string,
  o: { clip: [number, number, number, number]; out: string },
) {
  const m = await mupdf();
  const buf = await readFile(file);
  const doc = m.Document.openDocument(buf, 'image/png');
  const page = doc.loadPage(0);
  const [bx0, by0, bx1, by1] = page.getBounds();
  const origW = buf.readUInt32BE(16);
  const origH = buf.readUInt32BE(20);
  const sx = origW / (bx1 - bx0);
  const sy = origH / (by1 - by0);
  const full = page.toPixmap(m.Matrix.scale(sx, sy), m.ColorSpace.DeviceRGB, false, true);
  const [px0, py0, px1, py1] = o.clip;
  const width = Math.round(px1 - px0);
  const height = Math.round(py1 - py0);
  if (width <= 0 || height <= 0) throw new Error('The clip rectangle is empty or outside bounds');
  const pixmap = new m.Pixmap(m.ColorSpace.DeviceRGB, [0, 0, width, height], false);
  const from = full.getPixels();
  const to = pixmap.getPixels();
  const n = full.getNumberOfComponents();
  for (let row = 0; row < height; row++) {
    const src = (py0 + row) * full.getStride() + px0 * n;
    to.set(from.subarray(src, src + width * n), row * pixmap.getStride());
  }
  await mkdir(path.dirname(o.out), { recursive: true });
  await writeFile(o.out, Buffer.from(pixmap.asPNG()));
  return { file: o.out, width, height };
}

export interface UploadPdfOptions {
  name?: string;
}

export interface UploadPdfResult {
  key: string;
  url: string;
  ufsUrl: string;
  name: string;
  size: number;
}

type UtApiType = typeof import('uploadthing/server', { with: { 'resolution-mode': 'import' } });
let utLib: UtApiType | undefined;
let utClient: InstanceType<UtApiType['UTApi']> | undefined;

async function getUtApi() {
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

/** Uploads a PDF from a local path or remote URL to UploadThing online storage. */
export async function uploadPdf(
  fileOrUrl: string,
  options?: UploadPdfOptions,
): Promise<UploadPdfResult> {
  const { utapi, UTFile } = await getUtApi();
  const isUrl = /^https?:\/\//i.test(fileOrUrl);

  if (isUrl) {
    const filename =
      options?.name ??
      (path.basename(new URL(fileOrUrl).pathname) || 'document.pdf');
    const [res] = await utapi.uploadFilesFromUrl([
      {
        url: fileOrUrl,
        name: filename,
      },
    ]);
    if (res?.error) {
      throw new Error(`Upload failed: ${res.error.message}`);
    }
    if (!res?.data) {
      throw new Error('Upload failed: no data returned from UploadThing');
    }
    return {
      key: res.data.key,
      url: res.data.ufsUrl ?? res.data.url,
      ufsUrl: res.data.ufsUrl,
      name: res.data.name,
      size: res.data.size,
    };
  }

  const resolved = path.resolve(fileOrUrl);
  const buffer = await readFile(resolved);
  const filename = options?.name ?? path.basename(resolved);
  const file = new UTFile([buffer], filename, { type: 'application/pdf' });
  const [res] = await utapi.uploadFiles([file]);

  if (res?.error) {
    throw new Error(`Upload failed: ${res.error.message}`);
  }
  if (!res?.data) {
    throw new Error('Upload failed: no data returned from UploadThing');
  }

  return {
    key: res.data.key,
    url: res.data.ufsUrl ?? res.data.url,
    ufsUrl: res.data.ufsUrl,
    name: res.data.name,
    size: res.data.size,
  };
}
