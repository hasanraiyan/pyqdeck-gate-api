import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { navigate } from '../App';
import type { Job, WorkspaceResponse } from '../types';
import { AssetsDrawer } from './AssetsDrawer';
import { CropPanel } from './CropPanel';
import { PageViewer } from './PageViewer';
import { Progress } from './Progress';
import { TextPanel } from './TextPanel';

const STATUS_LABEL: Record<WorkspaceResponse['workspace']['status'], string> = {
  new: 'not processed',
  ingesting: 'processing',
  review: 'in review',
  done: 'handoff ready',
};

export function WorkspaceView({ id }: { id: string }) {
  const [data, setData] = useState<WorkspaceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [pageNumber, setPageNumber] = useState<number | null>(null);
  const [selectedCropId, setSelectedCropId] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [assetsOpen, setAssetsOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(
    async (options: { keepPage?: boolean } = {}) => {
      try {
        const response = await api.workspace(id);
        setData(response);
        setError(null);
        if (!options.keepPage) {
          setPageNumber((current) => {
            if (current && response.workspace.pages.some((page) => page.n === current)) return current;
            const pending = response.workspace.pages.find((page) =>
              page.crops.some((crop) => crop.decision === 'pending'),
            );
            return pending?.n ?? response.workspace.pages[0]?.n ?? null;
          });
        }
        if (response.workspace.status === 'ingesting' && response.workspace.lastJob) {
          try {
            const running = await api.job(response.workspace.lastJob.id);
            setJob(running.job);
          } catch {
            // The job may have finished and been cleaned up.
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [id],
  );

  useEffect(() => {
    void load();
    const message = sessionStorage.getItem('studio.flash');
    if (message) {
      sessionStorage.removeItem('studio.flash');
      setFlash(message);
    }
  }, [load]);

  async function startProcessing(overrides: Record<string, unknown> = {}) {
    if (!data) return;
    setBusy(true);
    setError(null);
    try {
      const response = await api.ingest(id, {
        ...data.workspace.options,
        ...overrides,
      });
      setJob(response.job);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function rerun() {
    if (
      !window.confirm(
        'Re-run rendering, OCR and detection for this paper?\nAccepted assets stay in public/images. Crop decisions are kept only when the boxes are unchanged.',
      )
    ) {
      return;
    }
    void startProcessing();
  }

  if (loading) {
    return (
      <div className="page">
        <div className="empty-card">Opening workspace…</div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="page">
        <header className="subhero">
          <button className="ghost" onClick={() => navigate('/')}>
            ← Papers
          </button>
        </header>
        <div className="banner error">{error ?? 'Workspace not found.'}</div>
      </div>
    );
  }

  const { workspace, counts, suggestions, manifestPath } = data;
  const page = workspace.pages.find((item) => item.n === pageNumber) ?? null;
  const selectedCrop = page?.crops.find((crop) => crop.id === selectedCropId) ?? null;

  return (
    <div className="page workspace-page">
      <header className="workspace-top">
        <button className="ghost" onClick={() => navigate('/')}>
          ← Papers
        </button>
        <div className="title-block">
          <h1>{workspace.title}</h1>
          <span className="muted small">
            {workspace.id} · {workspace.pdf}
          </span>
        </div>
        <span className={`status ${workspace.status}`}>{STATUS_LABEL[workspace.status]}</span>

        <div className="workspace-counts">
          <span>
            <b>{counts.pages}</b> pages
          </span>
          <span>
            <b>{counts.crops}</b> crops
          </span>
          <span className={counts.pending ? 'warn-text' : ''}>
            <b>{counts.pending}</b> pending
          </span>
          <span>
            <b>{counts.assets}</b> assets
          </span>
        </div>

        <div className="spacer" />

        <a className="ghost button" href={api.pdfUrl(id)} target="_blank" rel="noreferrer">
          Open PDF
        </a>
        <button className="ghost" onClick={rerun} disabled={busy || Boolean(job)}>
          Re-run
        </button>
        <button className="primary" onClick={() => setAssetsOpen(true)}>
          Assets ({counts.assets})
        </button>
      </header>

      {job && (
        <Progress
          job={job}
          onDone={() => {
            setJob(null);
            void load({ keepPage: true });
          }}
          onCancel={() => {
            window.setTimeout(() => void load({ keepPage: true }), 900);
          }}
        />
      )}

      {flash && (
        <div className="banner warn">
          {flash}
          <button className="ghost small" onClick={() => setFlash(null)}>
            dismiss
          </button>
        </div>
      )}
      {error && (
        <div className="banner error">
          {error}
          <button className="ghost small" onClick={() => setError(null)}>
            dismiss
          </button>
        </div>
      )}

      {workspace.status === 'done' && (
        <div className="banner success">
          <b>Handoff ready.</b> The AI can read <code>{manifestPath}</code> and write the questions.
        </div>
      )}

      {workspace.pages.length === 0 && !job ? (
        <StartPanel
          options={workspace.options}
          busy={busy}
          onStart={(overrides) => void startProcessing(overrides)}
        />
      ) : (
        <div className="workspace-body">
          <aside className="page-list">
            <div className="panel-head compact">
              <h2>Pages</h2>
              <span className="muted small">{workspace.pages.length}</span>
            </div>
            <div className="page-list-scroll">
              {workspace.pages.map((item) => {
                const pending = item.crops.filter((crop) => crop.decision === 'pending').length;
                const accepted = item.crops.filter((crop) => crop.assetId).length;
                return (
                  <button
                    key={item.n}
                    className={`page-item ${pageNumber === item.n ? 'active' : ''}`}
                    onClick={() => {
                      setPageNumber(item.n);
                      setSelectedCropId(null);
                    }}
                  >
                    <span className="page-number">{item.n}</span>
                    <span className="page-meta">
                      <span>
                        {item.crops.length} crop{item.crops.length === 1 ? '' : 's'}
                        {accepted > 0 ? ` · ${accepted} saved` : ''}
                      </span>
                      {item.detectError && <span className="dot bad" title="detection failed" />}
                      {pending > 0 && <span className="dot warn" title={`${pending} pending`} />}
                    </span>
                  </button>
                );
              })}
            </div>
          </aside>

          <main className="viewer-column">
            {page ? (
              <PageViewer
                workspaceId={id}
                page={page}
                selectedCropId={selectedCropId}
                onSelectCrop={setSelectedCropId}
                onCropCreated={() => void load({ keepPage: true })}
                onError={setError}
              />
            ) : (
              <div className="empty-card">
                <b>No page selected</b>
                <p>Pick a page from the left.</p>
              </div>
            )}
          </main>

          <aside className="side-panels">
            {page && (
              <>
                <CropPanel
                  workspaceId={id}
                  page={page}
                  suggestions={suggestions}
                  selectedCropId={selectedCrop?.id ?? null}
                  onSelectCrop={setSelectedCropId}
                  onRefresh={() => void load({ keepPage: true })}
                  onError={setError}
                />
                <TextPanel page={page} />
              </>
            )}
          </aside>
        </div>
      )}

      {assetsOpen && (
        <AssetsDrawer
          workspace={workspace}
          counts={counts}
          manifestPath={manifestPath}
          onClose={() => setAssetsOpen(false)}
          onRefresh={() => void load({ keepPage: true })}
          onError={setError}
        />
      )}
    </div>
  );
}

function StartPanel({
  options,
  busy,
  onStart,
}: {
  options: WorkspaceResponse['workspace']['options'];
  busy: boolean;
  onStart: (overrides: Record<string, unknown>) => void;
}) {
  const [scale, setScale] = useState(options.scale);
  const [psm, setPsm] = useState(options.psm);
  const [conf, setConf] = useState(options.conf);
  const [padding, setPadding] = useState(options.padding);
  const [ocr, setOcr] = useState(options.ocr);
  const [detect, setDetect] = useState(options.detect);
  const [crop, setCrop] = useState(options.crop);

  return (
    <section className="start-panel">
      <div>
        <div className="eyebrow">Pipeline</div>
        <h2>Ready to process this paper</h2>
        <p className="muted">
          Rendering, OCR and diagram detection run locally. A 65-page paper can take a few minutes.
        </p>
      </div>

      <div className="field-row">
        <label>
          Render scale
          <input
            type="number"
            min={1}
            max={4}
            step={0.5}
            value={scale}
            onChange={(e) => setScale(Number(e.target.value))}
          />
        </label>
        <label>
          Tesseract PSM
          <select value={psm} onChange={(e) => setPsm(Number(e.target.value))}>
            <option value={3}>3 · auto layout</option>
            <option value={4}>4 · single column</option>
            <option value={6}>6 · single block (old scans)</option>
            <option value={11}>11 · sparse text</option>
          </select>
        </label>
        <label>
          YOLO confidence
          <input
            type="number"
            min={0}
            max={1}
            step={0.05}
            value={conf}
            onChange={(e) => setConf(Number(e.target.value))}
          />
        </label>
        <label>
          Crop padding
          <input
            type="number"
            min={0}
            max={120}
            value={padding}
            onChange={(e) => setPadding(Number(e.target.value))}
          />
        </label>
      </div>

      <div className="checks">
        <label>
          <input type="checkbox" checked={ocr} onChange={(e) => setOcr(e.target.checked)} /> OCR
        </label>
        <label>
          <input type="checkbox" checked={detect} onChange={(e) => setDetect(e.target.checked)} />{' '}
          Detect diagrams
        </label>
        <label>
          <input type="checkbox" checked={crop} onChange={(e) => setCrop(e.target.checked)} />{' '}
          Auto-crop
        </label>
      </div>

      <button
        className="primary big"
        disabled={busy}
        onClick={() => onStart({ scale, psm, conf, padding, ocr, detect, crop })}
      >
        {busy ? 'Starting…' : 'Start processing'}
      </button>
    </section>
  );
}
