import { useState } from 'react';
import { api } from '../api';
import type { Workspace, WorkspaceCounts } from '../types';

export function AssetsDrawer({
  workspace,
  counts,
  manifestPath,
  onClose,
  onRefresh,
  onError,
}: {
  workspace: Workspace;
  counts: WorkspaceCounts;
  manifestPath: string;
  onClose: () => void;
  onRefresh: () => void;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ path: string; warnings: string[] } | null>(null);

  async function finish() {
    const acceptedWithoutAsset = workspace.pages
      .flatMap((page) => page.crops)
      .filter((crop) => crop.decision === 'accepted' && !crop.assetId).length;
    const force = counts.pending > 0 || acceptedWithoutAsset > 0;
    if (
      force &&
      !window.confirm(
        `${counts.pending} pending crop(s) and ${acceptedWithoutAsset} accepted crop(s) without an asset.\nFinish anyway? Pending crops will not be in the manifest.`,
      )
    ) {
      return;
    }

    setBusy(true);
    try {
      const response = await api.finish(workspace.id, force);
      setResult({ path: response.path, warnings: response.warnings });
      onRefresh();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function remove(assetId: string) {
    if (!window.confirm(`Remove asset "${assetId}" from public/images and content/assets.json?`)) return;
    setBusy(true);
    try {
      await api.removeAsset(workspace.id, assetId);
      onRefresh();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={(event) => event.stopPropagation()}>
        <header className="drawer-head">
          <div>
            <div className="eyebrow">Handoff</div>
            <h2>Approved assets ({workspace.assets.length})</h2>
          </div>
          <button className="ghost" onClick={onClose}>
            ✕
          </button>
        </header>

        <div className="drawer-stats">
          <span>
            <b>{counts.accepted}</b> accepted
          </span>
          <span>
            <b>{counts.pending}</b> pending
          </span>
          <span>
            <b>{counts.rejected}</b> rejected
          </span>
        </div>

        {workspace.assets.length === 0 && (
          <div className="empty-card small">
            <b>No assets yet</b>
            <p>Accept a crop and click “Add to assets” to put it in public/images.</p>
          </div>
        )}

        <div className="asset-list">
          {workspace.assets.map((asset) => (
            <article key={asset.assetId} className="asset-row">
              <img src={api.assetUrl(asset.assetId)} alt={asset.alt ?? asset.assetId} />
              <div className="asset-info">
                <code>{asset.assetId}</code>
                <span className="muted small">
                  page {asset.page}
                  {asset.questionNo ? ` · Q${asset.questionNo}` : ''} · {asset.kind} ·{' '}
                  {asset.width}×{asset.height}
                </span>
                <span className="asset-alt">{asset.alt || <em>no alt text</em>}</span>
              </div>
              <button className="ghost danger small" disabled={busy} onClick={() => void remove(asset.assetId)}>
                Remove
              </button>
            </article>
          ))}
        </div>

        <footer className="drawer-foot">
          {result ? (
            <div className="banner success compact">
              <b>Manifest written.</b>
              <div>
                <code>{result.path}</code>
              </div>
              {result.warnings.map((warning) => (
                <div key={warning} className="muted small">
                  {warning}
                </div>
              ))}
            </div>
          ) : (
            <p className="muted small">
              Finish writes <code>{manifestPath}</code>. The AI reads that file and the page text to
              write questions. Images stay local until the API is redeployed.
            </p>
          )}

          <div className="drawer-actions">
            <a className="ghost button" href={`/api/workspaces/${workspace.id}/manifest`} target="_blank" rel="noreferrer">
              View manifest
            </a>
            <button className="primary" disabled={busy} onClick={() => void finish()}>
              {busy ? 'Writing…' : 'Finish & write manifest'}
            </button>
          </div>
        </footer>
      </aside>
    </div>
  );
}
