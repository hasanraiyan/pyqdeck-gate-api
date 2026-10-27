import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_OPTIONS,
  normalizePaper,
  parseSet,
  parseYear,
  sortAssets,
  workspaceCounts,
  workspaceId,
  workspaceTitle,
} from './model';
import { HttpError } from './http';
import { STUDIO_ROOT, workspaceDir } from './paths';
import type {
  CropDecision,
  CropKind,
  StudioAsset,
  StudioCrop,
  StudioOptions,
  StudioWorkspace,
  WorkspaceSummary,
} from './types';

const WORKSPACE_FILE = 'workspace.json';

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  const body = `${JSON.stringify(data, null, 2)}\n`;
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, body, 'utf8');
  try {
    await rename(tmp, file);
  } catch {
    // Windows can refuse to replace a file that is briefly open.
    await writeFile(file, body, 'utf8');
    await unlink(tmp).catch(() => undefined);
  }
}

export async function ensureStudioRoot(): Promise<void> {
  await mkdir(STUDIO_ROOT, { recursive: true });
}

export function workspaceFile(id: string): string {
  return path.join(workspaceDir(id), WORKSPACE_FILE);
}

export async function readWorkspace(id: string): Promise<StudioWorkspace> {
  let workspace: StudioWorkspace;
  try {
    workspace = await readJson<StudioWorkspace>(workspaceFile(id));
  } catch {
    throw new HttpError(404, `Workspace "${id}" was not found.`);
  }
  if (!workspace || workspace.version !== 1) {
    throw new HttpError(500, `Workspace "${id}" is not readable.`);
  }
  return workspace;
}

export async function writeWorkspace(workspace: StudioWorkspace): Promise<StudioWorkspace> {
  workspace.updatedAt = new Date().toISOString();
  workspace.assets = sortAssets(workspace.assets);
  await writeJsonAtomic(workspaceFile(workspace.id), workspace);
  return workspace;
}

export async function listWorkspaces(): Promise<WorkspaceSummary[]> {
  await ensureStudioRoot();
  const entries = await readdir(STUDIO_ROOT, { withFileTypes: true }).catch(() => []);
  const summaries: WorkspaceSummary[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const workspace = await readWorkspace(entry.name);
      summaries.push({
        id: workspace.id,
        paper: workspace.paper,
        year: workspace.year,
        set: workspace.set,
        title: workspace.title,
        status: workspace.status,
        updatedAt: workspace.updatedAt,
        counts: workspaceCounts(workspace),
      });
    } catch {
      // A half-written or old folder should not break the home screen.
    }
  }
  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export interface CreateWorkspaceInput {
  paper: string;
  year: number | string;
  set?: number | string | null;
  options?: Partial<StudioOptions>;
  source: StudioWorkspace['source'];
  pdf: string;
  outdir: string;
}

export async function createWorkspace(
  input: CreateWorkspaceInput,
): Promise<{ workspace: StudioWorkspace; resumed: boolean }> {
  const paper = normalizePaper(input.paper);
  const year = parseYear(input.year);
  const set = parseSet(input.set);
  const id = workspaceId(paper, year, set);
  const dir = workspaceDir(id);
  const file = workspaceFile(id);

  if (existsSync(file)) {
    return { workspace: await readWorkspace(id), resumed: true };
  }

  await mkdir(dir, { recursive: true });
  const now = new Date().toISOString();
  const workspace: StudioWorkspace = {
    version: 1,
    id,
    paper,
    year,
    set,
    title: workspaceTitle(paper, year, set),
    status: 'new',
    createdAt: now,
    updatedAt: now,
    source: input.source,
    pdf: input.pdf,
    outdir: input.outdir,
    options: { ...DEFAULT_OPTIONS, ...input.options },
    pages: [],
    assets: [],
  };
  await writeWorkspace(workspace);
  return { workspace, resumed: false };
}

export function findCrop(workspace: StudioWorkspace, cropId: string): StudioCrop {
  for (const page of workspace.pages) {
    const crop = page.crops.find((c) => c.id === cropId);
    if (crop) return crop;
  }
  throw new HttpError(404, `Crop "${cropId}" is not in this workspace.`);
}

export function updateCrop(
  workspace: StudioWorkspace,
  cropId: string,
  patch: {
    decision?: CropDecision;
    kind?: CropKind;
    alt?: string | null;
    questionNo?: number | null;
    assetId?: string | null;
    addedAt?: string | null;
    box?: [number, number, number, number];
    contentBox?: [number, number, number, number];
    file?: string;
    width?: number;
    height?: number;
    editedAt?: string | null;
  },
): StudioCrop {
  const crop = findCrop(workspace, cropId);
  if (patch.decision !== undefined) crop.decision = patch.decision;
  if (patch.kind !== undefined) crop.kind = patch.kind;
  if (patch.alt !== undefined) crop.alt = patch.alt ?? undefined;
  if (patch.questionNo !== undefined) crop.questionNo = patch.questionNo ?? undefined;
  if (patch.assetId !== undefined) crop.assetId = patch.assetId ?? undefined;
  if (patch.addedAt !== undefined) crop.addedAt = patch.addedAt ?? undefined;
  if (patch.box !== undefined) crop.box = patch.box;
  if (patch.contentBox !== undefined) crop.contentBox = patch.contentBox;
  if (patch.file !== undefined) crop.file = patch.file;
  if (patch.width !== undefined) crop.width = patch.width;
  if (patch.height !== undefined) crop.height = patch.height;
  if (patch.editedAt !== undefined) crop.editedAt = patch.editedAt ?? undefined;
  return crop;
}

export function addAsset(workspace: StudioWorkspace, asset: StudioAsset): StudioAsset {
  workspace.assets = sortAssets([...workspace.assets.filter((a) => a.assetId !== asset.assetId), asset]);
  return asset;
}

export function removeAsset(workspace: StudioWorkspace, assetId: string): StudioAsset | undefined {
  const asset = workspace.assets.find((a) => a.assetId === assetId);
  workspace.assets = workspace.assets.filter((a) => a.assetId !== assetId);
  if (asset) {
    const crop = workspace.pages
      .flatMap((p) => p.crops)
      .find((c) => c.id === asset.cropId);
    if (crop) {
      crop.assetId = undefined;
      crop.addedAt = undefined;
      if (crop.decision === 'accepted') crop.decision = 'pending';
    }
  }
  return asset;
}
