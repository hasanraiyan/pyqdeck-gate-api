import type { DetectionBox } from '@/cli/ingest';

/** The only thing the studio asks a human to do: approve figures for questions. */
export type CropDecision = 'pending' | 'accepted' | 'rejected';
export type CropKind = 'figure' | 'option' | 'table' | 'note';

export interface StudioOptions {
  scale: number;
  ocr: boolean;
  detect: boolean;
  crop: boolean;
  conf: number;
  /** White space kept around a manually drawn crop, in page pixels. */
  padding: number;
  /** Tesseract page segmentation mode. 6 is better for old scanned booklets. */
  psm: number;
}

export interface StudioCrop {
  id: string;
  page: number;
  source: 'auto' | 'manual';
  /** The rectangle that was actually cut out of page.png (padding included). */
  box: [number, number, number, number];
  /** The rectangle the human or YOLO selected, before padding. */
  contentBox: [number, number, number, number];
  file: string;
  width: number;
  height: number;
  decision: CropDecision;
  kind?: CropKind;
  assetId?: string;
  alt?: string;
  questionNo?: number;
  createdAt: string;
  addedAt?: string;
  /** Set when a human moved or resized the box, so a re-run does not throw the fix away. */
  editedAt?: string;
}

export interface StudioPage {
  n: number;
  folder: string;
  image: string;
  annotatedImage?: string;
  width: number;
  height: number;
  nativeText: string;
  ocrText?: string;
  ocrError?: string;
  detections: DetectionBox[];
  detectError?: string;
  crops: StudioCrop[];
}

export interface StudioAsset {
  assetId: string;
  cropId: string;
  page: number;
  questionNo?: number;
  kind: CropKind;
  box: [number, number, number, number];
  file: string;
  url: string;
  alt?: string;
  width: number;
  height: number;
  addedAt: string;
  /** Bumped when the crop behind an asset is adjusted, so previews refresh. */
  editedAt?: string;
}

export type WorkspaceStatus = 'new' | 'ingesting' | 'review' | 'done';

export interface StudioWorkspace {
  version: 1;
  id: string;
  paper: string;
  year: number;
  set?: number;
  title: string;
  status: WorkspaceStatus;
  createdAt: string;
  updatedAt: string;
  source: {
    type: 'url' | 'upload' | 'path';
    url?: string;
    path?: string;
    originalName?: string;
  };
  pdf: string;
  outdir: string;
  options: StudioOptions;
  pages: StudioPage[];
  assets: StudioAsset[];
  lastJob?: {
    id: string;
    status: string;
    startedAt: string;
    finishedAt?: string;
    error?: string;
  };
}

export interface StudioManifestPage {
  n: number;
  image: string;
  textFile: string;
  ocrFile?: string;
  nativeText: string;
  ocrText?: string;
  detectError?: string;
  ocrError?: string;
}

export interface StudioManifest {
  version: 1;
  workspace: string;
  paper: string;
  year: number;
  set?: number;
  generatedAt: string;
  /** Every accepted asset, ready for the agent/CLI that writes the questions. */
  assets: StudioAsset[];
  /** Page text travels with the assets so the AI does not have to guess file paths. */
  pages: StudioManifestPage[];
}

export interface JobProgress {
  page: number;
  total: number;
  textLength: number;
  ocrLength?: number;
  detectionsCount?: number;
  cropsCount?: number;
  folder: string;
  width: number;
  height: number;
  detectError?: string;
  ocrError?: string;
}

export interface StudioJobSnapshot {
  id: string;
  workspaceId: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  progress?: JobProgress;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  log: string[];
}

export interface WorkspaceCounts {
  pages: number;
  detected: number;
  crops: number;
  pending: number;
  accepted: number;
  rejected: number;
  assets: number;
  pagesWithDetectError: number;
}

export interface WorkspaceSummary {
  id: string;
  paper: string;
  year: number;
  set?: number;
  title: string;
  status: WorkspaceStatus;
  updatedAt: string;
  counts: WorkspaceCounts;
}
