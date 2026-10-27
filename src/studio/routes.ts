import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import express, { Router, type Request } from 'express';
import { downloadPdf, imageCrop } from '@/cli/pdf';
import { addAsset as addAssetToContent } from '@/cli/ops';
import { asyncHandler, HttpError } from './http';
import { jobs, type IngestJobOptions } from './jobs';
import {
  buildManifest,
  clampBox,
  CROP_KINDS,
  normalizePaper,
  paddedBox,
  parseSet,
  parseYear,
  suggestAssetId,
  validateAssetId,
  workspaceCounts,
  workspaceId,
} from './model';
import {
  CONTENT_ROOT,
  fromRepoRel,
  IMAGES_ROOT,
  isInside,
  PUBLIC_ROOT,
  REPO_ROOT,
  toRepoRel,
  workspaceDir,
} from './paths';
import {
  addAsset,
  createWorkspace,
  findCrop,
  listWorkspaces,
  readWorkspace,
  removeAsset,
  updateCrop,
  workspaceFile,
  writeWorkspace,
} from './store';
import type {
  CropDecision,
  CropKind,
  StudioAsset,
  StudioOptions,
  StudioWorkspace,
} from './types';

const execFileAsync = promisify(execFile);

const DECISIONS: CropDecision[] = ['pending', 'accepted', 'rejected'];

function body<T>(req: { body: unknown }): T {
  return (req.body ?? {}) as T;
}

/** Model helpers throw plain Errors for bad input; the API should answer 400, not 500. */
function userInput<T>(fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, err instanceof Error ? err.message : String(err));
  }
}

/** Express 5 types allow arrays for wildcard params; every studio param is a single string. */
function param(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value !== 'string' || !value) throw new HttpError(400, `Missing "${name}" in the URL.`);
  return value;
}

function numberInRange(value: unknown, name: string, min: number, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new HttpError(400, `${name} must be a number between ${min} and ${max}.`);
  }
  return n;
}

function booleanOrUndefined(value: unknown, name: string): boolean | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new HttpError(400, `${name} must be true or false.`);
}

function readOptions(raw: Record<string, unknown>): IngestJobOptions {
  const options: IngestJobOptions = {};
  if (typeof raw.pages === 'string' && raw.pages.trim()) options.pages = raw.pages.trim();
  const scale = numberInRange(raw.scale, 'scale', 1, 4);
  if (scale !== undefined) options.scale = scale;
  const conf = numberInRange(raw.conf, 'conf', 0, 1);
  if (conf !== undefined) options.conf = conf;
  const padding = numberInRange(raw.padding, 'padding', 0, 120);
  if (padding !== undefined) options.padding = padding;
  const psm = numberInRange(raw.psm, 'psm', 0, 13);
  if (psm !== undefined) options.psm = psm;
  const ocr = booleanOrUndefined(raw.ocr, 'ocr');
  if (ocr !== undefined) options.ocr = ocr;
  const detect = booleanOrUndefined(raw.detect, 'detect');
  if (detect !== undefined) options.detect = detect;
  const crop = booleanOrUndefined(raw.crop, 'crop');
  if (crop !== undefined) options.crop = crop;
  return options;
}

function parseCropKind(value: unknown, fallback: CropKind = 'figure'): CropKind {
  if (value === undefined || value === null || value === '') return fallback;
  if (!CROP_KINDS.includes(value as CropKind)) {
    throw new HttpError(400, `kind must be one of: ${CROP_KINDS.join(', ')}.`);
  }
  return value as CropKind;
}

function parseDecision(value: unknown): CropDecision {
  if (!DECISIONS.includes(value as CropDecision)) {
    throw new HttpError(400, `decision must be one of: ${DECISIONS.join(', ')}.`);
  }
  return value as CropDecision;
}

function parseQuestionNo(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 250) {
    throw new HttpError(400, 'questionNo must be a whole number between 1 and 250.');
  }
  return n;
}

function suggestionFor(workspace: StudioWorkspace, cropId: string): string {
  const crop = findCrop(workspace, cropId);
  const used = new Set(workspace.assets.map((asset) => asset.assetId));
  for (const page of workspace.pages) {
    for (const item of page.crops) if (item.assetId) used.add(item.assetId);
  }
  return suggestAssetId(workspace, crop, used);
}

interface CreateInput {
  paper: string;
  year: number | string;
  set?: number | string | null;
  options?: Partial<StudioOptions>;
  source: StudioWorkspace['source'];
  bytes?: Buffer;
}

async function createFromSource(input: CreateInput): Promise<{
  workspace: StudioWorkspace;
  resumed: boolean;
}> {
  const paper = userInput(() => normalizePaper(input.paper));
  const year = userInput(() => parseYear(input.year));
  const set = userInput(() => parseSet(input.set));
  const id = workspaceId(paper, year, set);
  const file = workspaceFile(id);
  if (existsSync(file)) {
    return { workspace: await readWorkspace(id), resumed: true };
  }

  const dir = workspaceDir(id);
  await mkdir(dir, { recursive: true });
  const pdfAbs = path.join(dir, 'source.pdf');

  try {
    if (input.source.type === 'url') {
      if (!input.source.url) throw new HttpError(400, 'A PDF URL is required.');
      let url: URL;
      try {
        url = new URL(input.source.url);
      } catch {
        throw new HttpError(400, 'That is not a valid URL.');
      }
      if (!/^https?:$/.test(url.protocol)) throw new HttpError(400, 'Only http(s) PDF links work.');
      await downloadPdf(url.toString(), pdfAbs);
    } else if (input.source.type === 'path') {
      if (!input.source.path) throw new HttpError(400, 'A local PDF path is required.');
      const source = path.resolve(input.source.path);
      const info = await stat(source).catch(() => undefined);
      if (!info?.isFile()) throw new HttpError(400, `No PDF file at ${source}`);
      await copyFile(source, pdfAbs);
    } else {
      if (!input.bytes || input.bytes.length === 0) throw new HttpError(400, 'The uploaded PDF is empty.');
      await writeFile(pdfAbs, input.bytes);
    }

    const outdirAbs = path.join(dir, 'pages');
    await mkdir(outdirAbs, { recursive: true });
    return await createWorkspace({
      paper,
      year,
      set,
      options: input.options,
      source: input.source,
      pdf: toRepoRel(pdfAbs),
      outdir: toRepoRel(outdirAbs),
    });
  } catch (err) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

async function readContentAssets(): Promise<{ id: string }[]> {
  const text = await readFile(path.join(CONTENT_ROOT, 'assets.json'), 'utf8').catch(() => '[]');
  return JSON.parse(text) as { id: string }[];
}

async function removeContentAsset(assetId: string): Promise<void> {
  const assetsPath = path.join(CONTENT_ROOT, 'assets.json');
  const assets = await readContentAssets();
  await writeFile(
    assetsPath,
    `${JSON.stringify(
      assets.filter((asset) => asset.id !== assetId),
      null,
      2,
    )}\n`,
    'utf8',
  );
  for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
    await rm(path.join(IMAGES_ROOT, `${assetId}${ext}`), { force: true }).catch(() => undefined);
  }
}

async function assetReferencedBy(assetId: string): Promise<string | undefined> {
  const editions = path.join(CONTENT_ROOT, 'editions');
  const entries = await readdir(editions, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const text = await readFile(path.join(editions, entry.name, 'questions.json'), 'utf8').catch(
      () => '',
    );
    if (text.includes(`"${assetId}"`)) return entry.name;
  }
  return undefined;
}

async function removeAssetCompletely(
  workspace: StudioWorkspace,
  assetId: string,
): Promise<StudioAsset> {
  const asset = workspace.assets.find((item) => item.assetId === assetId);
  if (!asset) throw new HttpError(404, `Asset "${assetId}" is not in this workspace.`);
  const usedBy = await assetReferencedBy(assetId);
  if (usedBy) {
    throw new HttpError(
      409,
      `Asset "${assetId}" is already used by ${usedBy}. Remove that question reference first.`,
    );
  }
  await removeContentAsset(assetId);
  removeAsset(workspace, assetId);
  return asset;
}

function parseBox(value: unknown, pageWidth: number, pageHeight: number): {
  contentBox: [number, number, number, number];
  box: [number, number, number, number];
} {
  if (!Array.isArray(value) || value.length !== 4 || value.some((n) => !Number.isFinite(Number(n)))) {
    throw new HttpError(400, 'box must be four numbers: x0, y0, x1, y1.');
  }
  const contentBox = clampBox(
    [Number(value[0]), Number(value[1]), Number(value[2]), Number(value[3])],
    pageWidth,
    pageHeight,
  );
  if (contentBox[2] - contentBox[0] < 8 || contentBox[3] - contentBox[1] < 8) {
    throw new HttpError(400, 'The crop is too small. Draw a bigger rectangle.');
  }
  return { contentBox, box: contentBox };
}

export function createStudioRouter(): Router {
  const router = Router();

  router.get(
    '/health',
    asyncHandler(async (_req, res) => {
      const python = await execFileAsync('python', ['--version'])
        .then((r) => ({ ok: true, version: `${r.stdout}${r.stderr}`.trim() }))
        .catch((err: Error) => ({ ok: false, version: err.message }));
      const modelPath = process.env.DIAGRAM_MODEL_PATH ?? 'D:/model/best.pt';
      const model = { path: modelPath, exists: existsSync(modelPath) };
      const script = {
        path: path.join(REPO_ROOT, 'scripts', 'detect_diagrams.py'),
        exists: existsSync(path.join(REPO_ROOT, 'scripts', 'detect_diagrams.py')),
      };
      const tesseractData = existsSync(path.join(REPO_ROOT, 'eng.traineddata'));
      res.json({
        ok: python.ok && model.exists && script.exists,
        cwd: REPO_ROOT,
        node: process.version,
        python,
        model,
        detectScript: script,
        tesseractData,
      });
    }),
  );

  router.get(
    '/workspaces',
    asyncHandler(async (_req, res) => {
      res.json({
        workspaces: await listWorkspaces(),
        activeWorkspaceId: jobs.activeWorkspaceId(),
        activeJob: jobs.activeJob(),
      });
    }),
  );

  router.post(
    '/workspaces',
    asyncHandler(async (req, res) => {
      const input = body<{
        paper?: string;
        year?: number | string;
        set?: number | string | null;
        options?: Partial<StudioOptions>;
        source?: { type?: 'url' | 'path'; url?: string; path?: string };
      }>(req);
      if (!input.paper || input.year === undefined) {
        throw new HttpError(400, 'paper and year are required.');
      }
      if (input.source?.type !== 'url' && input.source?.type !== 'path') {
        throw new HttpError(400, 'source.type must be "url" or "path".');
      }
      const { workspace, resumed } = await createFromSource({
        paper: input.paper,
        year: input.year,
        set: input.set,
        options: input.options,
        source: {
          type: input.source.type,
          url: input.source.url,
          path: input.source.path ? path.resolve(input.source.path) : undefined,
        },
      });
      res.status(resumed ? 200 : 201).json({ workspace, resumed });
    }),
  );

  router.post(
    '/workspaces/upload',
    express.raw({ type: 'application/pdf', limit: '250mb' }),
    asyncHandler(async (req, res) => {
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        throw new HttpError(400, 'Send the PDF as the raw request body with Content-Type: application/pdf.');
      }
      const paper = req.get('x-paper');
      const year = req.get('x-year');
      if (!paper || !year) throw new HttpError(400, 'x-paper and x-year headers are required.');
      const originalName = decodeURIComponent(req.get('x-filename') ?? 'upload.pdf');
      const set = req.get('x-set') ?? undefined;
      const { workspace, resumed } = await createFromSource({
        paper,
        year,
        set,
        source: { type: 'upload', originalName },
        bytes: req.body,
      });
      res.status(resumed ? 200 : 201).json({ workspace, resumed });
    }),
  );

  router.get(
    '/workspaces/:id',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      if (workspace.status === 'ingesting' && !jobs.isWorkspaceRunning(workspace.id)) {
        workspace.status = workspace.pages.length > 0 ? 'review' : 'new';
        if (workspace.lastJob) {
          workspace.lastJob.status = 'error';
          workspace.lastJob.error = 'The studio restarted while this paper was being processed.';
        }
        await writeWorkspace(workspace);
      }

      const used = new Set(workspace.assets.map((asset) => asset.assetId));
      const suggestions: Record<string, string> = {};
      for (const page of workspace.pages) {
        for (const crop of page.crops) {
          if (crop.assetId) continue;
          const id = suggestAssetId(workspace, crop, used);
          suggestions[crop.id] = id;
          used.add(id);
        }
      }

      res.json({
        workspace,
        counts: workspaceCounts(workspace),
        suggestions,
        running: jobs.isWorkspaceRunning(workspace.id),
        manifestPath: toRepoRel(path.join(workspaceDir(workspace.id), 'approved-assets.json')),
      });
    }),
  );

  router.get(
    '/workspaces/:id/file',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      const relative = String(req.query.path ?? '');
      if (!relative) throw new HttpError(400, 'path is required.');
      // Page and crop paths are repo-relative, but only this workspace's own files may be read.
      let absolute: string;
      try {
        absolute = fromRepoRel(relative);
      } catch {
        throw new HttpError(400, 'That path is not allowed.');
      }
      if (!isInside(workspaceDir(workspace.id), absolute)) {
        throw new HttpError(403, 'That file is not part of this workspace.');
      }
      const info = await stat(absolute).catch(() => undefined);
      if (!info?.isFile()) throw new HttpError(404, 'File not found.');
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(absolute);
    }),
  );

  router.get(
    '/workspaces/:id/pdf',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      res.sendFile(fromRepoRel(workspace.pdf));
    }),
  );

  router.get(
    '/assets/:assetId/file',
    asyncHandler(async (req, res) => {
      const assetId = userInput(() => validateAssetId(param(req, 'assetId')));
      const found = ['.png', '.jpg', '.jpeg', '.webp']
        .map((extension) => path.join(IMAGES_ROOT, `${assetId}${extension}`))
        .find((file) => existsSync(file));
      if (!found) throw new HttpError(404, `No image file for asset "${assetId}".`);
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(found);
    }),
  );

  router.post(
    '/workspaces/:id/ingest',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      const options = readOptions(body<Record<string, unknown>>(req));
      const job = await jobs.startIngest(workspace.id, options);
      res.status(202).json({ job });
    }),
  );

  router.post(
    '/workspaces/:id/pages/:n/crops',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      const pageNumber = Number(param(req, 'n'));
      const page = workspace.pages.find((item) => item.n === pageNumber);
      if (!page) throw new HttpError(404, `Page ${pageNumber} is not in this workspace.`);

      const input = body<{
        box?: unknown;
        padding?: number;
        kind?: string;
        questionNo?: number | string | null;
      }>(req);
      const parsed = parseBox(input.box, page.width, page.height);
      const padding = numberInRange(input.padding, 'padding', 0, 120) ?? workspace.options.padding;
      const box = paddedBox(parsed.contentBox, page.width, page.height, padding);
      const kind = parseCropKind(input.kind);
      const questionNo = parseQuestionNo(input.questionNo);

      const usedIds = new Set(page.crops.map((crop) => crop.id));
      let counter = 1;
      let cropId = `p${String(page.n).padStart(2, '0')}-m${counter}`;
      while (usedIds.has(cropId)) {
        counter += 1;
        cropId = `p${String(page.n).padStart(2, '0')}-m${counter}`;
      }

      const cropAbs = path.join(
        fromRepoRel(page.folder),
        'crops',
        `crop-${cropId}.png`,
      );
      const result = await imageCrop(fromRepoRel(page.image), { clip: box, out: cropAbs });
      const crop = {
        id: cropId,
        page: page.n,
        source: 'manual' as const,
        box,
        contentBox: parsed.contentBox,
        file: toRepoRel(cropAbs),
        width: result.width,
        height: result.height,
        decision: 'pending' as const,
        kind,
        questionNo: questionNo ?? undefined,
        createdAt: new Date().toISOString(),
      };
      page.crops.push(crop);
      await writeWorkspace(workspace);

      res.status(201).json({
        crop,
        suggestedAssetId: suggestionFor(workspace, crop.id),
        counts: workspaceCounts(workspace),
      });
    }),
  );

  router.patch(
    '/workspaces/:id/crops/:cropId',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      const input = body<{
        decision?: string;
        kind?: string;
        alt?: string | null;
        questionNo?: number | string | null;
        box?: unknown;
        padding?: number;
      }>(req);
      const crop = findCrop(workspace, param(req, 'cropId'));
      const decision = input.decision !== undefined ? parseDecision(input.decision) : undefined;
      const kind = input.kind !== undefined ? parseCropKind(input.kind, crop.kind ?? 'figure') : undefined;
      const questionNo = parseQuestionNo(input.questionNo);

      if (decision === 'rejected' && crop.assetId) {
        await removeAssetCompletely(workspace, crop.assetId);
      }

      let updatedAsset: StudioAsset | undefined;
      if (input.box !== undefined) {
        // A human fixed a detected rectangle: cut the page again and keep the asset in sync.
        const page = workspace.pages.find((item) => item.n === crop.page);
        if (!page) throw new HttpError(404, `Page ${crop.page} is not in this workspace.`);
        const parsed = parseBox(input.box, page.width, page.height);
        const padding = numberInRange(input.padding, 'padding', 0, 120) ?? 0;
        const box = paddedBox(parsed.contentBox, page.width, page.height, padding);
        const cropAbs = fromRepoRel(crop.file);
        const cut = await imageCrop(fromRepoRel(page.image), { clip: box, out: cropAbs });
        const editedAt = new Date().toISOString();
        updateCrop(workspace, crop.id, {
          box,
          contentBox: parsed.contentBox,
          width: cut.width,
          height: cut.height,
          editedAt,
        });

        const asset = crop.assetId
          ? workspace.assets.find((item) => item.assetId === crop.assetId)
          : undefined;
        if (asset) {
          const entry = await addAssetToContent(
            CONTENT_ROOT,
            PUBLIC_ROOT,
            asset.assetId,
            cropAbs,
            {
              width: cut.width,
              height: cut.height,
              altText: asset.alt,
              upload: false,
            },
          );
          asset.box = box;
          asset.width = cut.width;
          asset.height = cut.height;
          asset.url = entry.url;
          asset.editedAt = editedAt;
          updatedAsset = asset;
        }
      }

      updateCrop(workspace, crop.id, {
        decision,
        kind,
        alt: input.alt,
        questionNo,
      });
      await writeWorkspace(workspace);
      res.json({
        crop: findCrop(workspace, crop.id),
        asset: updatedAsset,
        suggestedAssetId: suggestionFor(workspace, crop.id),
        counts: workspaceCounts(workspace),
      });
    }),
  );

  router.post(
    '/workspaces/:id/crops/:cropId/asset',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      const crop = findCrop(workspace, param(req, 'cropId'));
      if (crop.assetId) {
        throw new HttpError(
          409,
          `This crop is already saved as "${crop.assetId}". Remove that asset before adding it again.`,
        );
      }

      const input = body<{
        id?: string;
        alt?: string;
        kind?: string;
        questionNo?: number | string | null;
      }>(req);
      const id = userInput(() =>
        validateAssetId(input.id?.trim() || suggestionFor(workspace, crop.id)),
      );
      const alt = input.alt?.trim() || undefined;
      if (alt && alt.length > 1000) throw new HttpError(400, 'Alt text is too long (max 1000).');
      const kind = parseCropKind(input.kind, crop.kind ?? 'figure');
      const questionNo = parseQuestionNo(input.questionNo);
      const effectiveQuestionNo = questionNo === null ? undefined : (questionNo ?? crop.questionNo);

      const existing = await readContentAssets();
      if (existing.some((asset) => asset.id === id)) {
        throw new HttpError(
          409,
          `Asset id "${id}" already exists in content/assets.json. Pick another id.`,
        );
      }

      const entry = await addAssetToContent(
        CONTENT_ROOT,
        PUBLIC_ROOT,
        id,
        fromRepoRel(crop.file),
        {
          width: crop.width,
          height: crop.height,
          altText: alt,
          upload: false,
        },
      );

      const extension = path.extname(crop.file) || '.png';
      const asset: StudioAsset = {
        assetId: id,
        cropId: crop.id,
        page: crop.page,
        questionNo: effectiveQuestionNo,
        kind,
        box: crop.box,
        file: toRepoRel(path.join(IMAGES_ROOT, `${id}${extension}`)),
        url: entry.url,
        alt,
        width: crop.width,
        height: crop.height,
        addedAt: new Date().toISOString(),
      };
      addAsset(workspace, asset);
      updateCrop(workspace, crop.id, {
        decision: 'accepted',
        kind,
        assetId: id,
        alt,
        questionNo: effectiveQuestionNo ?? null,
        addedAt: asset.addedAt,
      });
      await writeWorkspace(workspace);

      res.status(201).json({
        asset,
        crop: findCrop(workspace, crop.id),
        counts: workspaceCounts(workspace),
      });
    }),
  );

  router.delete(
    '/workspaces/:id/assets/:assetId',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      const asset = await removeAssetCompletely(workspace, param(req, 'assetId'));
      await writeWorkspace(workspace);
      res.json({ removed: asset, counts: workspaceCounts(workspace) });
    }),
  );

  router.post(
    '/workspaces/:id/finish',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      const force = Boolean(body<{ force?: boolean }>(req).force);
      const counts = workspaceCounts(workspace);

      if (counts.pending > 0 && !force) {
        throw new HttpError(
          409,
          `${counts.pending} crop(s) are still pending. Accept or reject them, or finish with force.`,
        );
      }
      const acceptedWithoutAsset = workspace.pages
        .flatMap((page) => page.crops)
        .filter((crop) => crop.decision === 'accepted' && !crop.assetId);
      if (acceptedWithoutAsset.length > 0 && !force) {
        throw new HttpError(
          409,
          `${acceptedWithoutAsset.length} accepted crop(s) have no asset id. Add them as assets, reject them, or finish with force.`,
        );
      }

      const manifest = buildManifest(workspace);
      const manifestPath = path.join(workspaceDir(workspace.id), 'approved-assets.json');
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      workspace.status = 'done';
      await writeWorkspace(workspace);

      res.json({
        manifest,
        path: toRepoRel(manifestPath),
        counts,
        warnings:
          counts.pending > 0 || acceptedWithoutAsset.length > 0
            ? ['Finished with force: pending crops were not included.']
            : [],
      });
    }),
  );

  router.get(
    '/workspaces/:id/manifest',
    asyncHandler(async (req, res) => {
      const workspace = await readWorkspace(param(req, 'id'));
      const manifestPath = path.join(workspaceDir(workspace.id), 'approved-assets.json');
      const exists = existsSync(manifestPath);
      const manifest = exists
        ? (JSON.parse(await readFile(manifestPath, 'utf8')) as unknown)
        : buildManifest(workspace);
      res.json({ manifest, path: toRepoRel(manifestPath), exists });
    }),
  );

  router.get(
    '/jobs/:id',
    asyncHandler(async (req, res) => {
      const job = jobs.get(param(req, 'id'));
      if (!job) throw new HttpError(404, `Job "${param(req, 'id')}" was not found.`);
      res.json({ job: job.snapshot() });
    }),
  );

  router.post(
    '/jobs/:id/cancel',
    asyncHandler(async (req, res) => {
      res.json({ job: jobs.cancel(param(req, 'id')) });
    }),
  );

  router.get('/jobs/:id/events', (req, res) => {
    const job = jobs.get(param(req, 'id'));
    if (!job) {
      res.status(404).json({ error: `Job "${param(req, 'id')}" was not found.` });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');

    let closed = false;
    const send = (type: string, data: unknown) => {
      if (closed) return;
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const unsubscribe = job.subscribe(({ type, data }) => {
      send(type, data);
      if (type === 'done') {
        closed = true;
        setTimeout(() => res.end(), 50);
      }
    });

    if (job.status !== 'running') {
      send('done', job.snapshot());
      closed = true;
      setTimeout(() => res.end(), 50);
    }

    const heartbeat = setInterval(() => {
      if (!closed) res.write(': ping\n\n');
    }, 15_000);

    req.on('close', () => {
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  return router;
}
