export type CropDecision = 'pending' | 'accepted' | 'rejected';
export type CropKind = 'figure' | 'option' | 'table' | 'note';

export interface DetectionBox {
  index: number;
  box: [number, number, number, number];
  conf: number;
  class: string;
}

export interface Crop {
  id: string;
  page: number;
  source: 'auto' | 'manual';
  box: [number, number, number, number];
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
  editedAt?: string;
}

export interface Page {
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
  crops: Crop[];
}

export interface Asset {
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
  editedAt?: string;
}

export interface Workspace {
  version: 1;
  id: string;
  paper: string;
  year: number;
  set?: number;
  title: string;
  status: 'new' | 'ingesting' | 'review' | 'done';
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
  options: {
    scale: number;
    ocr: boolean;
    detect: boolean;
    crop: boolean;
    conf: number;
    padding: number;
    psm: number;
  };
  pages: Page[];
  assets: Asset[];
  lastJob?: {
    id: string;
    status: string;
    startedAt: string;
    finishedAt?: string;
    error?: string;
  };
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
  status: Workspace['status'];
  updatedAt: string;
  counts: WorkspaceCounts;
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

export interface Job {
  id: string;
  workspaceId: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  progress?: JobProgress;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  log: string[];
}

export interface WorkspaceResponse {
  workspace: Workspace;
  counts: WorkspaceCounts;
  suggestions: Record<string, string>;
  running: boolean;
  manifestPath: string;
}

export interface Health {
  ok: boolean;
  cwd: string;
  node: string;
  python: { ok: boolean; version: string };
  model: { path: string; exists: boolean };
  detectScript: { path: string; exists: boolean };
  tesseractData: boolean;
}

export interface ManifestPage {
  n: number;
  image: string;
  textFile: string;
  ocrFile?: string;
  nativeText: string;
  ocrText?: string;
  detectError?: string;
  ocrError?: string;
}

export interface Manifest {
  version: 1;
  workspace: string;
  paper: string;
  year: number;
  set?: number;
  generatedAt: string;
  assets: Asset[];
  pages: ManifestPage[];
}
