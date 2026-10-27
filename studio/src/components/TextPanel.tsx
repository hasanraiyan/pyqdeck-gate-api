import { useState } from 'react';
import type { Page } from '../types';

export function TextPanel({ page }: { page: Page }) {
  const [tab, setTab] = useState<'native' | 'ocr'>('native');
  const [copied, setCopied] = useState(false);
  const text = tab === 'native' ? page.nativeText : (page.ocrText ?? '');

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // Clipboard can be blocked; selecting the text still works.
    }
  }

  return (
    <section className="text-panel">
      <div className="panel-head">
        <h2>Page text</h2>
        <button className="ghost small" onClick={() => void copy()} disabled={!text}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>

      <div className="tabs small">
        <button
          className={tab === 'native' ? 'tab active' : 'tab'}
          onClick={() => setTab('native')}
        >
          Native ({page.nativeText.length})
        </button>
        <button className={tab === 'ocr' ? 'tab active' : 'tab'} onClick={() => setTab('ocr')}>
          OCR ({page.ocrText?.length ?? 0})
        </button>
      </div>

      {page.ocrError && <div className="banner warn compact">OCR: {page.ocrError}</div>}
      {!text && (
        <div className="empty-card small">
          {tab === 'native'
            ? 'No selectable text. This is probably a scanned page: use the OCR tab or the page image.'
            : 'OCR produced no text on this page.'}
        </div>
      )}
      {text && <pre className="page-text">{text}</pre>}

      <div className="detection-summary">
        <span className="muted small">
          {page.detections.length} YOLO detection(s)
          {page.detectError ? ' · detection failed' : ''}
        </span>
      </div>
    </section>
  );
}
