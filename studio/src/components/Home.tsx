import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { navigate } from '../App';
import type { Health, WorkspaceSummary } from '../types';

function when(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const STATUS_LABEL: Record<WorkspaceSummary['status'], string> = {
  new: 'not processed',
  ingesting: 'processing',
  review: 'in review',
  done: 'handoff ready',
};

export function Home() {
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, healthResult] = await Promise.all([api.workspaces(), api.health()]);
      setWorkspaces(list.workspaces);
      setActiveId(list.activeWorkspaceId);
      setHealth(healthResult);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="page home">
      <header className="hero">
        <div>
          <div className="eyebrow">PYQDeck Gate · content pipeline</div>
          <h1>Gate Studio</h1>
          <p>
            PDF in, page images and OCR out. You approve the figures; the AI writes the questions
            from your approved assets.
          </p>
        </div>
        <button className="primary big" onClick={() => navigate('/new')}>
          + New question paper
        </button>
      </header>

      {error && <div className="banner error">{error}</div>}

      <section className="health-row">
        <span className={`pill ${health?.ok ? 'ok' : 'warn'}`}>
          {health ? (health.ok ? 'pipeline ready' : 'pipeline needs attention') : 'checking pipeline…'}
        </span>
        {health && (
          <>
            <span className={`pill ${health.python.ok ? 'ok' : 'bad'}`}>
              python {health.python.ok ? health.python.version.replace(/^Python\s*/i, '') : 'missing'}
            </span>
            <span className={`pill ${health.model.exists ? 'ok' : 'bad'}`}>
              YOLO model {health.model.exists ? 'found' : 'missing'}
            </span>
            <span className={`pill ${health.detectScript.exists ? 'ok' : 'bad'}`}>
              detector {health.detectScript.exists ? 'ready' : 'missing'}
            </span>
            <span className={`pill ${health.tesseractData ? 'ok' : 'warn'}`}>
              tesseract data {health.tesseractData ? 'found' : 'will download'}
            </span>
          </>
        )}
        <span className="muted small">{health?.cwd}</span>
      </section>

      <section className="workspace-grid">
        {loading && <div className="empty-card">Loading papers…</div>}
        {!loading && workspaces.length === 0 && (
          <div className="empty-card">
            <h2>No papers yet</h2>
            <p>Add a GATE question paper URL or a local PDF to start the first review.</p>
            <button className="primary" onClick={() => navigate('/new')}>
              Add a paper
            </button>
          </div>
        )}
        {workspaces.map((workspace) => {
          const total = workspace.counts.crops;
          const decided = workspace.counts.accepted + workspace.counts.rejected;
          const progress = total === 0 ? 0 : Math.round((decided / total) * 100);
          return (
            <button
              key={workspace.id}
              className="workspace-card"
              onClick={() => navigate(`/w/${workspace.id}`)}
            >
              <div className="card-top">
                <div>
                  <h2>{workspace.title}</h2>
                  <div className="muted small">{workspace.id}</div>
                </div>
                <span className={`status ${workspace.status}`}>
                  {activeId === workspace.id ? 'processing now' : STATUS_LABEL[workspace.status]}
                </span>
              </div>

              <div className="card-stats">
                <span>
                  <b>{workspace.counts.pages}</b> pages
                </span>
                <span>
                  <b>{workspace.counts.crops}</b> crops
                </span>
                <span>
                  <b>{workspace.counts.assets}</b> assets
                </span>
                <span className={workspace.counts.pending > 0 ? 'warn-text' : ''}>
                  <b>{workspace.counts.pending}</b> pending
                </span>
              </div>

              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${progress}%` }} />
              </div>

              <div className="card-bottom">
                <span className="muted small">updated {when(workspace.updatedAt)}</span>
                {workspace.counts.pagesWithDetectError > 0 && (
                  <span className="warn-text small">
                    {workspace.counts.pagesWithDetectError} page(s) without detection
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </section>
    </div>
  );
}
