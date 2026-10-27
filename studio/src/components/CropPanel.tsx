import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { Crop, CropKind, Page } from '../types';

const KIND_LABEL: Record<CropKind, string> = {
  figure: 'Figure',
  option: 'Option image',
  table: 'Table',
  note: 'Note / annotation',
};

function CropCard({
  workspaceId,
  crop,
  suggestion,
  selected,
  onSelect,
  onRefresh,
  onError,
}: {
  workspaceId: string;
  crop: Crop;
  suggestion: string;
  selected: boolean;
  onSelect: () => void;
  onRefresh: () => void;
  onError: (message: string) => void;
}) {
  const [kind, setKind] = useState<CropKind>(crop.kind ?? 'figure');
  const [questionNo, setQuestionNo] = useState(crop.questionNo ? String(crop.questionNo) : '');
  const [assetId, setAssetId] = useState(crop.assetId ?? suggestion);
  const [alt, setAlt] = useState(crop.alt ?? '');
  const [busy, setBusy] = useState(false);
  const idTouched = useRef(false);

  useEffect(() => {
    setKind(crop.kind ?? 'figure');
    setQuestionNo(crop.questionNo ? String(crop.questionNo) : '');
    if (!idTouched.current || crop.assetId) setAssetId(crop.assetId ?? suggestion);
    setAlt(crop.alt ?? '');
  }, [crop.id, crop.assetId, crop.kind, crop.questionNo, crop.alt, suggestion]);

  function qNumber(): number | null | undefined {
    if (!questionNo.trim()) return null;
    const n = Number(questionNo);
    if (!Number.isInteger(n) || n < 1 || n > 250) {
      onError('Question number must be between 1 and 250.');
      return undefined;
    }
    return n;
  }

  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    try {
      await action();
      onRefresh();
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const status =
    crop.decision === 'rejected'
      ? 'rejected'
      : crop.assetId
        ? 'asset saved'
        : crop.decision === 'accepted'
          ? 'accepted — add asset'
          : 'pending';

  return (
    <article
      className={`crop-card ${crop.decision} ${selected ? 'selected' : ''}`}
      onClick={onSelect}
    >
      <div className="crop-thumb-wrap">
        <img
          className="crop-thumb"
          src={api.fileUrl(workspaceId, crop.file)}
          alt={`Crop ${crop.id}`}
        />
        <div className="crop-thumb-meta">
          <span className={`badge ${crop.decision}`}>{status}</span>
          <span className="muted small">
            {crop.source} · {crop.width}×{crop.height}
          </span>
        </div>
      </div>

      <div className="crop-fields">
        <div className="crop-row">
          <label>
            Kind
            <select value={kind} onChange={(e) => setKind(e.target.value as CropKind)}>
              {(Object.keys(KIND_LABEL) as CropKind[]).map((value) => (
                <option key={value} value={value}>
                  {KIND_LABEL[value]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Question
            <input
              value={questionNo}
              onChange={(e) => setQuestionNo(e.target.value)}
              placeholder="7"
              inputMode="numeric"
            />
          </label>
        </div>

        <label>
          Asset id
          <input
            value={assetId}
            onChange={(e) => {
              idTouched.current = true;
              setAssetId(e.target.value);
            }}
            placeholder={suggestion}
            disabled={Boolean(crop.assetId)}
          />
        </label>

        <label>
          Alt text <span className="muted">(what the picture shows)</span>
          <textarea
            value={alt}
            onChange={(e) => setAlt(e.target.value)}
            rows={2}
            placeholder="A circuit with a 5 V source, two resistors and a ground symbol"
          />
        </label>

        <div className="crop-actions">
          <button
            className="ghost success"
            disabled={busy || crop.assetId !== undefined}
            onClick={() =>
              void run(async () => {
                const q = qNumber();
                if (q === undefined) return;
                await api.updateCrop(workspaceId, crop.id, {
                  decision: 'accepted',
                  kind,
                  questionNo: q,
                  alt: alt.trim() || null,
                });
              })
            }
          >
            Accept
          </button>
          <button
            className="ghost danger"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                if (crop.assetId && !window.confirm('Rejecting this crop will remove its asset. Continue?'))
                  return;
                await api.updateCrop(workspaceId, crop.id, { decision: 'rejected' });
              })
            }
          >
            Reject
          </button>
          {crop.decision !== 'pending' && (
            <button
              className="ghost"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.updateCrop(workspaceId, crop.id, { decision: 'pending' });
                })
              }
            >
              Reset
            </button>
          )}
        </div>

        <div className="crop-actions">
          {!crop.assetId ? (
            <button
              className="primary"
              disabled={busy || !assetId.trim()}
              onClick={() =>
                void run(async () => {
                  const q = qNumber();
                  if (q === undefined) return;
                  await api.addAsset(workspaceId, crop.id, {
                    id: assetId.trim(),
                    alt: alt.trim() || undefined,
                    kind,
                    questionNo: q ?? undefined,
                  });
                })
              }
            >
              Add to assets
            </button>
          ) : (
            <>
              <span className="saved-id">✓ {crop.assetId}</span>
              <button
                className="ghost danger"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    if (!window.confirm(`Remove asset "${crop.assetId}" from public/images?`)) return;
                    await api.removeAsset(workspaceId, crop.assetId!);
                  })
                }
              >
                Remove
              </button>
            </>
          )}
        </div>
      </div>
    </article>
  );
}

export function CropPanel({
  workspaceId,
  page,
  suggestions,
  selectedCropId,
  onSelectCrop,
  onRefresh,
  onError,
}: {
  workspaceId: string;
  page: Page;
  suggestions: Record<string, string>;
  selectedCropId: string | null;
  onSelectCrop: (cropId: string) => void;
  onRefresh: () => void;
  onError: (message: string) => void;
}) {
  return (
    <section className="crop-panel">
      <div className="panel-head">
        <h2>Crops on page {page.n}</h2>
        <span className="muted small">{page.crops.length} candidate(s)</span>
      </div>

      {page.crops.length === 0 && (
        <div className="empty-card small">
          <b>No crops yet</b>
          <p>
            Use <b>Draw crop</b> in the viewer to select a figure, or re-run processing with
            detection enabled.
          </p>
        </div>
      )}

      <div className="crop-list">
        {page.crops.map((crop) => (
          <CropCard
            key={crop.id}
            workspaceId={workspaceId}
            crop={crop}
            suggestion={suggestions[crop.id] ?? ''}
            selected={selectedCropId === crop.id}
            onSelect={() => onSelectCrop(crop.id)}
            onRefresh={onRefresh}
            onError={onError}
          />
        ))}
      </div>
    </section>
  );
}
