import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { Page } from '../types';

type Box = [number, number, number, number];
type Mode = 'pan' | 'crop';

export function PageViewer({
  workspaceId,
  page,
  selectedCropId,
  onSelectCrop,
  onCropCreated,
  onError,
}: {
  workspaceId: string;
  page: Page;
  selectedCropId: string | null;
  onSelectCrop: (cropId: string | null) => void;
  onCropCreated: () => void;
  onError: (message: string) => void;
}) {
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [mode, setMode] = useState<Mode>('pan');
  const [draft, setDraft] = useState<Box | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const drag = useRef<
    | { kind: 'pan'; startX: number; startY: number; originX: number; originY: number }
    | { kind: 'crop'; startX: number; startY: number }
    | null
  >(null);

  useEffect(() => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setDraft(null);
    drag.current = null;
    setMode('pan');
  }, [page.n]);

  function point(event: React.PointerEvent): { x: number; y: number } {
    const svg = svgRef.current;
    if (!svg) return { x: 0, y: 0 };
    const rect = svg.getBoundingClientRect();
    const x = ((event.clientX - rect.left) / Math.max(1, rect.width)) * page.width;
    const y = ((event.clientY - rect.top) / Math.max(1, rect.height)) * page.height;
    return {
      x: Math.max(0, Math.min(page.width, x)),
      y: Math.max(0, Math.min(page.height, y)),
    };
  }

  function onPointerDown(event: React.PointerEvent<SVGSVGElement>) {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    if (mode === 'crop') {
      const p = point(event);
      drag.current = { kind: 'crop', startX: p.x, startY: p.y };
      setDraft([p.x, p.y, p.x, p.y]);
    } else {
      drag.current = {
        kind: 'pan',
        startX: event.clientX,
        startY: event.clientY,
        originX: offset.x,
        originY: offset.y,
      };
    }
  }

  function onPointerMove(event: React.PointerEvent<SVGSVGElement>) {
    const current = drag.current;
    if (!current) return;
    if (current.kind === 'pan') {
      setOffset({
        x: current.originX + event.clientX - current.startX,
        y: current.originY + event.clientY - current.startY,
      });
      return;
    }
    const p = point(event);
    setDraft([
      Math.min(current.startX, p.x),
      Math.min(current.startY, p.y),
      Math.max(current.startX, p.x),
      Math.max(current.startY, p.y),
    ]);
  }

  function onPointerUp(event: React.PointerEvent<SVGSVGElement>) {
    const current = drag.current;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (!current || current.kind !== 'crop') return;

    const box = draft;
    setDraft(null);
    if (!box || box[2] - box[0] < 8 || box[3] - box[1] < 8) {
      onError('That rectangle is too small. Drag a larger box around the figure.');
      return;
    }
    void api
      .createCrop(workspaceId, page.n, { box })
      .then(() => onCropCreated())
      .catch((err: unknown) =>
        onError(err instanceof Error ? err.message : 'Could not create that crop.'),
      );
  }

  function zoomBy(delta: number) {
    setZoom((value) => Math.max(0.5, Math.min(5, Math.round((value + delta) * 10) / 10)));
  }

  return (
    <section className="page-viewer">
      <div className="viewer-toolbar">
        <div className="tool-group">
          <button className="ghost" onClick={() => zoomBy(-0.25)} title="Zoom out">
            −
          </button>
          <span className="zoom-label">{Math.round(zoom * 100)}%</span>
          <button className="ghost" onClick={() => zoomBy(0.25)} title="Zoom in">
            +
          </button>
          <button
            className="ghost"
            onClick={() => {
              setZoom(1);
              setOffset({ x: 0, y: 0 });
            }}
          >
            Fit
          </button>
        </div>

        <div className="tool-group">
          <button
            className={mode === 'pan' ? 'tab active' : 'tab'}
            onClick={() => setMode('pan')}
          >
            Pan
          </button>
          <button
            className={mode === 'crop' ? 'tab active' : 'tab'}
            onClick={() => setMode('crop')}
          >
            Draw crop
          </button>
        </div>

        <span className="muted small">
          page {page.n} · {page.width}×{page.height}px · {page.crops.length} crops
        </span>
      </div>

      {page.detectError && (
        <div className="banner warn compact">
          Diagram detection failed on this page: {page.detectError}
        </div>
      )}

      <div className={`canvas-viewport ${mode}`}>
        <div
          className="canvas-transform"
          style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})` }}
        >
          <div
            className="page-canvas"
            style={{ aspectRatio: `${page.width} / ${page.height}` }}
          >
            <img
              src={api.fileUrl(workspaceId, page.image)}
              alt={`Question paper page ${page.n}`}
              draggable={false}
            />
            <svg
              ref={svgRef}
              className="page-overlay"
              viewBox={`0 0 ${page.width} ${page.height}`}
              preserveAspectRatio="none"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            >
              {page.detections.map((detection) => (
                <rect
                  key={`det-${detection.index}`}
                  className="det-box"
                  x={detection.box[0]}
                  y={detection.box[1]}
                  width={Math.max(1, detection.box[2] - detection.box[0])}
                  height={Math.max(1, detection.box[3] - detection.box[1])}
                  pointerEvents="none"
                />
              ))}

              {page.crops.map((crop) => (
                <g key={crop.id}>
                  <rect
                    className={`crop-box ${crop.decision} ${selectedCropId === crop.id ? 'selected' : ''}`}
                    x={crop.box[0]}
                    y={crop.box[1]}
                    width={Math.max(1, crop.box[2] - crop.box[0])}
                    height={Math.max(1, crop.box[3] - crop.box[1])}
                    pointerEvents={mode === 'crop' ? 'none' : 'all'}
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelectCrop(crop.id);
                    }}
                  />
                  <text
                    className={`crop-label ${crop.decision}`}
                    x={crop.box[0] + 4}
                    y={crop.box[1] + Math.max(12, page.width / 90)}
                    fontSize={Math.max(10, page.width / 90)}
                    pointerEvents="none"
                  >
                    {crop.assetId ?? crop.id}
                  </text>
                </g>
              ))}

              {draft && (
                <rect
                  className="draft-box"
                  x={draft[0]}
                  y={draft[1]}
                  width={Math.max(1, draft[2] - draft[0])}
                  height={Math.max(1, draft[3] - draft[1])}
                  pointerEvents="none"
                />
              )}
            </svg>
          </div>
        </div>
      </div>

      <div className="viewer-hint">
        {mode === 'crop'
          ? 'Drag a rectangle around the figure. Padding is added automatically.'
          : 'Drag to pan · use + / − to zoom · click a box to select it'}
      </div>
    </section>
  );
}
