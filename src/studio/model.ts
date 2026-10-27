import type {
  CropKind,
  StudioAsset,
  StudioCrop,
  StudioManifest,
  StudioOptions,
  StudioPage,
  StudioWorkspace,
  WorkspaceCounts,
} from './types';

export const DEFAULT_OPTIONS: StudioOptions = {
  scale: 2,
  ocr: true,
  detect: true,
  crop: true,
  conf: 0.25,
  padding: 15,
  psm: 3,
};

export const CROP_KINDS: CropKind[] = ['figure', 'option', 'table', 'note'];

export function normalizePaper(paper: string): string {
  const value = paper.trim().toUpperCase();
  if (!/^[A-Z]{2,6}$/.test(value)) throw new Error('Paper code must be 2-6 letters, e.g. CS or ME.');
  return value;
}

export function parseYear(value: number | string): number {
  const year = Number(value);
  if (!Number.isInteger(year) || year < 1990 || year > 2100) {
    throw new Error('Year must be a whole number between 1990 and 2100.');
  }
  return year;
}

export function parseSet(value: number | string | undefined | null): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const set = Number(value);
  if (!Number.isInteger(set) || set < 1 || set > 9) {
    throw new Error('Set must be a whole number between 1 and 9 (leave it empty if the paper has one set).');
  }
  return set;
}

export function workspaceId(paper: string, year: number, set?: number): string {
  return `${paper.toLowerCase()}-${year}${set ? `-set-${set}` : ''}`;
}

export function workspaceTitle(paper: string, year: number, set?: number): string {
  return `${paper.toUpperCase()} ${year}${set ? ` Set ${set}` : ''}`;
}

export function isWorkspaceId(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,80}$/.test(value);
}

export function clampBox(
  box: [number, number, number, number],
  width: number,
  height: number,
): [number, number, number, number] {
  const x0 = Math.max(0, Math.min(width, Math.round(box[0])));
  const y0 = Math.max(0, Math.min(height, Math.round(box[1])));
  const x1 = Math.max(0, Math.min(width, Math.round(box[2])));
  const y1 = Math.max(0, Math.min(height, Math.round(box[3])));
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}

/** A human's rectangle plus white space around it, kept inside the page. */
export function paddedBox(
  contentBox: [number, number, number, number],
  width: number,
  height: number,
  padding: number,
): [number, number, number, number] {
  const p = Math.max(0, Math.round(padding));
  return clampBox([contentBox[0] - p, contentBox[1] - p, contentBox[2] + p, contentBox[3] + p], width, height);
}

export function boxArea(box: [number, number, number, number]): number {
  return Math.max(0, box[2] - box[0]) * Math.max(0, box[3] - box[1]);
}

export function validateAssetId(id: string): string {
  const value = id.trim();
  if (!/^[a-z0-9][a-z0-9_-]{0,62}[a-z0-9]$/.test(value)) {
    throw new Error(
      'Asset id must be lowercase letters, numbers, "_" or "-", start and end with a letter/number, and be at most 64 characters.',
    );
  }
  return value;
}

/** `me21s1_q07`, then `_b`, `_c`... when the same question already has a figure. */
export function suggestAssetId(
  workspace: Pick<StudioWorkspace, 'paper' | 'year' | 'set'>,
  crop: Pick<StudioCrop, 'page' | 'questionNo' | 'kind'>,
  existingIds: Iterable<string>,
): string {
  const prefix = `${workspace.paper.toLowerCase()}${String(workspace.year).slice(-2)}${
    workspace.set ? `s${workspace.set}` : ''
  }`;
  const place = crop.questionNo
    ? `_q${String(crop.questionNo).padStart(2, '0')}`
    : `_p${String(crop.page).padStart(2, '0')}`;
  const base = `${prefix}${place}`;
  const used = new Set(existingIds);

  if (crop.kind === 'option') {
    for (const letter of 'abcdefgh') {
      const candidate = `${base}_${letter}`;
      if (!used.has(candidate)) return candidate;
    }
    return `${base}_a`;
  }
  if (crop.kind === 'table') {
    for (let i = 1; i < 20; i++) {
      const candidate = `${base}_t${i}`;
      if (!used.has(candidate)) return candidate;
    }
  }
  if (crop.kind === 'note') {
    for (let i = 1; i < 20; i++) {
      const candidate = `${base}_n${i}`;
      if (!used.has(candidate)) return candidate;
    }
  }
  if (!used.has(base)) return base;
  for (const letter of 'bcdefgh') {
    const candidate = `${base}_${letter}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}_x`;
}

export function workspaceCounts(workspace: StudioWorkspace): WorkspaceCounts {
  const crops = workspace.pages.flatMap((p) => p.crops);
  return {
    pages: workspace.pages.length,
    detected: workspace.pages.reduce((n, p) => n + p.detections.length, 0),
    crops: crops.length,
    pending: crops.filter((c) => c.decision === 'pending').length,
    accepted: crops.filter((c) => c.decision === 'accepted').length,
    rejected: crops.filter((c) => c.decision === 'rejected').length,
    assets: workspace.assets.length,
    pagesWithDetectError: workspace.pages.filter((p) => p.detectError).length,
  };
}

export function buildManifest(workspace: StudioWorkspace): StudioManifest {
  return {
    version: 1,
    workspace: workspace.id,
    paper: workspace.paper,
    year: workspace.year,
    set: workspace.set,
    generatedAt: new Date().toISOString(),
    assets: [...workspace.assets].sort((a, b) => a.assetId.localeCompare(b.assetId)),
    pages: [...workspace.pages]
      .sort((a, b) => a.n - b.n)
      .map((page) => ({
        n: page.n,
        image: page.image,
        textFile: `${page.folder}/text.txt`,
        ocrFile: page.ocrText ? `${page.folder}/ocr.txt` : undefined,
        nativeText: page.nativeText,
        ocrText: page.ocrText,
        detectError: page.detectError,
        ocrError: page.ocrError,
      })),
  };
}

const sameBox = (a: [number, number, number, number], b: [number, number, number, number]) =>
  Math.abs(a[0] - b[0]) <= 2 &&
  Math.abs(a[1] - b[1]) <= 2 &&
  Math.abs(a[2] - b[2]) <= 2 &&
  Math.abs(a[3] - b[3]) <= 2;

/**
 * Re-running the pipeline must not throw away human work. New detections keep the old
 * decision when the box is still the same, and manual crops / accepted crops survive even
 * when detection finds nothing this time.
 */
export function mergePageCrops(previousPages: StudioPage[], nextPages: StudioPage[]): StudioPage[] {
  const previousByPage = new Map(previousPages.map((page) => [page.n, page]));

  return nextPages.map((page) => {
    const oldCrops = previousByPage.get(page.n)?.crops ?? [];
    const oldById = new Map(oldCrops.map((crop) => [crop.id, crop]));
    const kept = new Set<string>();

    const crops = page.crops.map((crop) => {
      const old = oldById.get(crop.id);
      if (!old) return crop;

      // An asset was cut from this exact rectangle; keep the crop the asset points at.
      if (old.assetId) {
        kept.add(old.id);
        return old;
      }
      if (!sameBox(old.box, crop.box)) return crop;

      kept.add(old.id);
      return {
        ...crop,
        decision: old.decision,
        kind: old.kind,
        assetId: old.assetId,
        alt: old.alt,
        questionNo: old.questionNo,
        addedAt: old.addedAt,
      };
    });

    for (const old of oldCrops) {
      if (kept.has(old.id)) continue;
      const humanWork =
        old.source === 'manual' ||
        old.decision !== 'pending' ||
        Boolean(old.assetId) ||
        Boolean(old.editedAt);
      if (humanWork) crops.push(old);
    }

    return { ...page, crops };
  });
}

export function sortAssets(assets: StudioAsset[]): StudioAsset[] {
  return [...assets].sort((a, b) => a.assetId.localeCompare(b.assetId));
}
