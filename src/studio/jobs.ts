import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { ingestPdf, type IngestPageResult } from '@/cli/ingest';
import { HttpError } from './http';
import { mergePageCrops, paddedBox } from './model';
import { fromRepoRel, toRepoRel } from './paths';
import { readWorkspace, writeWorkspace } from './store';
import type {
  JobProgress,
  StudioCrop,
  StudioJobSnapshot,
  StudioOptions,
  StudioPage,
  StudioWorkspace,
} from './types';

export interface IngestJobOptions {
  pages?: string;
  scale?: number;
  ocr?: boolean;
  detect?: boolean;
  crop?: boolean;
  conf?: number;
  padding?: number;
  psm?: number;
}

type JobEvent = { type: string; data: unknown };
type Listener = (event: JobEvent) => void;

export class StudioJob {
  readonly id = randomUUID();
  readonly workspaceId: string;
  readonly startedAt = new Date().toISOString();
  readonly controller = new AbortController();
  status: StudioJobSnapshot['status'] = 'running';
  progress?: JobProgress;
  error?: string;
  finishedAt?: string;
  private readonly lines: string[] = [];
  private readonly emitter = new EventEmitter();

  constructor(workspaceId: string) {
    this.workspaceId = workspaceId;
  }

  log(message: string): void {
    this.lines.push(`${new Date().toISOString().slice(11, 19)} ${message}`);
    if (this.lines.length > 250) this.lines.shift();
    this.emit('log', this.snapshot());
  }

  subscribe(listener: Listener): () => void {
    this.emitter.on('event', listener);
    listener({ type: 'snapshot', data: this.snapshot() });
    return () => this.emitter.off('event', listener);
  }

  emit(type: string, data: unknown): void {
    this.emitter.emit('event', { type, data } satisfies JobEvent);
  }

  snapshot(): StudioJobSnapshot {
    return {
      id: this.id,
      workspaceId: this.workspaceId,
      status: this.status,
      progress: this.progress,
      error: this.error,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      log: [...this.lines],
    };
  }
}

function rel(file: string): string {
  return toRepoRel(path.isAbsolute(file) ? file : path.resolve(file));
}

function toStudioPage(result: IngestPageResult, padding: number): StudioPage {
  const now = new Date().toISOString();
  const crops: StudioCrop[] = result.crops.map((file, index) => {
    const detection = result.detections[index];
    const contentBox: [number, number, number, number] = detection
      ? [detection.box[0], detection.box[1], detection.box[2], detection.box[3]]
      : [0, 0, result.width, result.height];
    const box = paddedBox(contentBox, result.width, result.height, padding);
    return {
      id: `p${String(result.page).padStart(2, '0')}-c${index + 1}`,
      page: result.page,
      source: 'auto',
      box,
      contentBox,
      file: rel(file),
      width: box[2] - box[0],
      height: box[3] - box[1],
      decision: 'pending',
      createdAt: now,
    };
  });

  return {
    n: result.page,
    folder: rel(result.folder),
    image: rel(result.image),
    annotatedImage: result.annotatedImage ? rel(result.annotatedImage) : undefined,
    width: result.width,
    height: result.height,
    nativeText: result.nativeText,
    ocrText: result.ocrText,
    ocrError: result.ocrError,
    detections: result.detections,
    detectError: result.detectError,
    crops,
  };
}

class JobManager {
  private readonly jobs = new Map<string, StudioJob>();
  private activeJobId: string | null = null;

  get(id: string): StudioJob | undefined {
    return this.jobs.get(id);
  }

  isWorkspaceRunning(workspaceId: string): boolean {
    return this.activeJobId !== null && this.jobs.get(this.activeJobId)?.workspaceId === workspaceId;
  }

  activeWorkspaceId(): string | null {
    return this.activeJobId ? (this.jobs.get(this.activeJobId)?.workspaceId ?? null) : null;
  }

  activeJob(): StudioJobSnapshot | null {
    return this.activeJobId ? (this.jobs.get(this.activeJobId)?.snapshot() ?? null) : null;
  }

  cancel(id: string): StudioJobSnapshot {
    const job = this.jobs.get(id);
    if (!job) throw new HttpError(404, `Job "${id}" was not found`);
    if (job.status !== 'running') return job.snapshot();
    job.log('cancel requested');
    job.controller.abort();
    return job.snapshot();
  }

  async startIngest(workspaceId: string, input: IngestJobOptions): Promise<StudioJobSnapshot> {
    if (this.activeJobId) {
      const active = this.jobs.get(this.activeJobId);
      throw new HttpError(
        409,
        `Another paper is being processed (${active?.workspaceId ?? 'unknown'}). Wait for it to finish or cancel it.`,
      );
    }

    const workspace = await readWorkspace(workspaceId);
    if (workspace.status === 'ingesting') {
      throw new HttpError(409, 'This workspace is already being processed.');
    }

    this.prune();
    const job = new StudioJob(workspaceId);
    this.jobs.set(job.id, job);
    this.activeJobId = job.id;

    workspace.status = 'ingesting';
    workspace.options = this.mergeOptions(workspace.options, input);
    workspace.lastJob = {
      id: job.id,
      status: job.status,
      startedAt: job.startedAt,
    };
    try {
      await writeWorkspace(workspace);
    } catch (err) {
      this.activeJobId = null;
      this.jobs.delete(job.id);
      throw err;
    }

    void this.run(job, workspace, input);
    return job.snapshot();
  }

  /** Completed job snapshots are only useful while a tab is open; keep the recent ones. */
  private prune(): void {
    const finished = [...this.jobs.values()].filter((job) => job.status !== 'running');
    for (const job of finished.slice(0, Math.max(0, finished.length - 25))) {
      this.jobs.delete(job.id);
    }
  }

  private mergeOptions(current: StudioOptions, input: IngestJobOptions): StudioOptions {
    return {
      scale: input.scale ?? current.scale,
      ocr: input.ocr ?? current.ocr,
      detect: input.detect ?? current.detect,
      crop: input.crop ?? current.crop,
      conf: input.conf ?? current.conf,
      padding: input.padding ?? current.padding,
      psm: input.psm ?? current.psm,
    };
  }

  private async run(
    job: StudioJob,
    workspace: StudioWorkspace,
    input: IngestJobOptions,
  ): Promise<void> {
    try {
      job.log(`rendering ${workspace.pdf}`);
      const result = await ingestPdf(fromRepoRel(workspace.pdf), {
        pages: input.pages,
        scale: workspace.options.scale,
        outdir: fromRepoRel(workspace.outdir),
        ocr: workspace.options.ocr,
        detect: workspace.options.detect,
        crop: workspace.options.crop,
        conf: workspace.options.conf,
        padding: workspace.options.padding,
        psm: workspace.options.psm,
        signal: job.controller.signal,
        onProgress: (progress) => {
          job.progress = { ...progress, folder: rel(progress.folder) };
          const notes = [
            progress.detectError ? 'detect failed' : `${progress.detectionsCount ?? 0} diagrams`,
            `${progress.cropsCount ?? 0} crops`,
            `${progress.ocrLength ?? 0} OCR chars`,
          ];
          job.log(`page ${progress.page}/${progress.total}: ${notes.join(', ')}`);
          job.emit('progress', job.snapshot());
        },
      });

      const nextPages = result.pages.map((page) => toStudioPage(page, workspace.options.padding));
      const nextByPage = new Map(nextPages.map((page) => [page.n, page]));
      const combined = workspace.pages.map((page) => nextByPage.get(page.n) ?? page);
      for (const page of nextPages) {
        if (!combined.some((p) => p.n === page.n)) combined.push(page);
      }
      combined.sort((a, b) => a.n - b.n);
      workspace.pages = mergePageCrops(workspace.pages, combined);
      workspace.status = 'review';
      job.status = 'done';
      job.finishedAt = new Date().toISOString();
      job.log(`done: ${result.processedPages} page(s) in ${workspace.outdir}`);
      workspace.lastJob = {
        id: job.id,
        status: job.status,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
      };
      await writeWorkspace(workspace);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const cancelled = job.controller.signal.aborted;
      job.status = cancelled ? 'cancelled' : 'error';
      job.error = cancelled ? 'Cancelled by the user.' : message;
      job.finishedAt = new Date().toISOString();
      job.log(`${job.status}: ${job.error}`);
      workspace.status = workspace.pages.length > 0 ? 'review' : 'new';
      workspace.lastJob = {
        id: job.id,
        status: job.status,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        error: job.error,
      };
      await writeWorkspace(workspace).catch((saveError: unknown) => {
        console.error('[studio] could not save workspace after a failed job', saveError);
      });
    } finally {
      this.activeJobId = null;
      job.emit('done', job.snapshot());
    }
  }
}

export const jobs = new JobManager();
