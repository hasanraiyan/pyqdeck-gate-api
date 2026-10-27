import type {
  Asset,
  Crop,
  Health,
  Job,
  Manifest,
  Workspace,
  WorkspaceCounts,
  WorkspaceResponse,
  WorkspaceSummary,
} from './types';

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data: unknown = undefined;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    // A proxy or Vite error page is not JSON.
  }
  if (!response.ok) {
    const message =
      data && typeof data === 'object' && 'error' in data
        ? String((data as { error: unknown }).error)
        : text || `${response.status} ${response.statusText}`;
    throw new Error(message);
  }
  return data as T;
}

export interface CreateResponse {
  workspace: Workspace;
  resumed: boolean;
}

export const api = {
  get<T>(url: string): Promise<T> {
    return request<T>('GET', url);
  },
  post<T>(url: string, body?: unknown): Promise<T> {
    return request<T>('POST', url, body);
  },
  patch<T>(url: string, body?: unknown): Promise<T> {
    return request<T>('PATCH', url, body);
  },
  del<T>(url: string): Promise<T> {
    return request<T>('DELETE', url);
  },

  health(): Promise<Health> {
    return request<Health>('GET', '/api/health');
  },

  workspaces(): Promise<{
    workspaces: WorkspaceSummary[];
    activeWorkspaceId: string | null;
    activeJob: Job | null;
  }> {
    return request('GET', '/api/workspaces');
  },

  workspace(id: string): Promise<WorkspaceResponse> {
    return request('GET', `/api/workspaces/${encodeURIComponent(id)}`);
  },

  create(body: {
    paper: string;
    year: number;
    set?: number;
    options: Partial<Workspace['options']>;
    source: { type: 'url' | 'path'; url?: string; path?: string };
  }): Promise<CreateResponse> {
    return request('POST', '/api/workspaces', body);
  },

  async upload(
    file: File,
    meta: { paper: string; year: number; set?: number },
  ): Promise<CreateResponse> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/pdf',
      'x-paper': meta.paper,
      'x-year': String(meta.year),
      'x-filename': encodeURIComponent(file.name),
    };
    if (meta.set) headers['x-set'] = String(meta.set);
    const response = await fetch('/api/workspaces/upload', {
      method: 'POST',
      headers,
      body: file,
    });
    const text = await response.text();
    const data = text ? (JSON.parse(text) as CreateResponse & { error?: string }) : undefined;
    if (!response.ok) throw new Error(data?.error ?? `Upload failed (${response.status})`);
    return data as CreateResponse;
  },

  ingest(id: string, options: Partial<Workspace['options']> & { pages?: string }): Promise<{ job: Job }> {
    return request('POST', `/api/workspaces/${encodeURIComponent(id)}/ingest`, options);
  },

  job(jobId: string): Promise<{ job: Job }> {
    return request('GET', `/api/jobs/${encodeURIComponent(jobId)}`);
  },

  cancelJob(jobId: string): Promise<{ job: Job }> {
    return request('POST', `/api/jobs/${encodeURIComponent(jobId)}/cancel`);
  },

  createCrop(
    id: string,
    page: number,
    body: { box: [number, number, number, number]; padding?: number; kind?: string; questionNo?: number },
  ): Promise<{ crop: Crop; suggestedAssetId: string; counts: WorkspaceCounts }> {
    return request('POST', `/api/workspaces/${encodeURIComponent(id)}/pages/${page}/crops`, body);
  },

  updateCrop(
    id: string,
    cropId: string,
    body: {
      decision?: string;
      kind?: string;
      alt?: string | null;
      questionNo?: number | null;
      /** New rectangle in page pixels. Omit to leave the image alone. */
      box?: [number, number, number, number];
      /** White space to add around `box` before cutting. */
      padding?: number;
    },
  ): Promise<{ crop: Crop; asset?: Asset; suggestedAssetId: string; counts: WorkspaceCounts }> {
    return request(
      'PATCH',
      `/api/workspaces/${encodeURIComponent(id)}/crops/${encodeURIComponent(cropId)}`,
      body,
    );
  },

  addAsset(
    id: string,
    cropId: string,
    body: { id: string; alt?: string; kind?: string; questionNo?: number },
  ): Promise<{ asset: Asset; crop: Crop; counts: WorkspaceCounts }> {
    return request(
      'POST',
      `/api/workspaces/${encodeURIComponent(id)}/crops/${encodeURIComponent(cropId)}/asset`,
      body,
    );
  },

  removeAsset(id: string, assetId: string): Promise<{ removed: Asset; counts: WorkspaceCounts }> {
    return request(
      'DELETE',
      `/api/workspaces/${encodeURIComponent(id)}/assets/${encodeURIComponent(assetId)}`,
    );
  },

  finish(id: string, force: boolean): Promise<{
    manifest: Manifest;
    path: string;
    counts: WorkspaceCounts;
    warnings: string[];
  }> {
    return request('POST', `/api/workspaces/${encodeURIComponent(id)}/finish`, { force });
  },

  manifest(id: string): Promise<{ manifest: Manifest; path: string; exists: boolean }> {
    return request('GET', `/api/workspaces/${encodeURIComponent(id)}/manifest`);
  },

  fileUrl(id: string, relativePath: string): string {
    return `/api/workspaces/${encodeURIComponent(id)}/file?path=${encodeURIComponent(relativePath)}`;
  },

  assetUrl(assetId: string): string {
    return `/api/assets/${encodeURIComponent(assetId)}/file`;
  },

  pdfUrl(id: string): string {
    return `/api/workspaces/${encodeURIComponent(id)}/pdf`;
  },
};
