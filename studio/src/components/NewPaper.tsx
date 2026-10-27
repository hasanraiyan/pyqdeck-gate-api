import { useState } from 'react';
import { api } from '../api';
import { navigate } from '../App';

type SourceType = 'url' | 'upload' | 'path';

export function NewPaper() {
  const [paper, setPaper] = useState('CS');
  const [year, setYear] = useState(String(new Date().getFullYear()));
  const [set, setSet] = useState('');
  const [sourceType, setSourceType] = useState<SourceType>('url');
  const [url, setUrl] = useState('');
  const [localPath, setLocalPath] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [scale, setScale] = useState(2);
  const [psm, setPsm] = useState(3);
  const [conf, setConf] = useState(0.25);
  const [padding, setPadding] = useState(15);
  const [ocr, setOcr] = useState(true);
  const [detect, setDetect] = useState(true);
  const [crop, setCrop] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const options = { scale, psm, conf, padding, ocr, detect, crop };

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);

    if (!paper.trim()) return setError('Paper code is required.');
    if (!year.trim()) return setError('Year is required.');
    if (sourceType === 'url' && !url.trim()) return setError('Paste the question paper PDF URL.');
    if (sourceType === 'path' && !localPath.trim()) return setError('Give the local PDF path.');
    if (sourceType === 'upload' && !file) return setError('Choose a PDF file.');

    setBusy(true);
    const meta = {
      paper: paper.trim().toUpperCase(),
      year: Number(year),
      set: set.trim() ? Number(set) : undefined,
    };

    try {
      const created =
        sourceType === 'upload' && file
          ? await api.upload(file, meta)
          : await api.create({
              ...meta,
              options,
              source:
                sourceType === 'url'
                  ? { type: 'url', url: url.trim() }
                  : { type: 'path', path: localPath.trim() },
            });

      if (!created.resumed) {
        try {
          await api.ingest(created.workspace.id, options);
        } catch (err) {
          sessionStorage.setItem(
            'studio.flash',
            err instanceof Error ? err.message : 'The paper was added, but processing did not start.',
          );
        }
      }
      navigate(`/w/${created.workspace.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <div className="page">
      <header className="subhero">
        <button className="ghost" onClick={() => navigate('/')}>
          ← Papers
        </button>
        <div>
          <div className="eyebrow">New question paper</div>
          <h1>Add a GATE paper</h1>
          <p>
            One paper and one set per workspace. The PDF is rendered, OCR'd, and scanned for
            diagrams; then you approve the crops.
          </p>
        </div>
      </header>

      {error && <div className="banner error">{error}</div>}

      <form className="new-paper" onSubmit={submit}>
        <section className="panel">
          <h2>Paper</h2>
          <div className="field-row">
            <label>
              Paper code
              <input
                value={paper}
                onChange={(e) => setPaper(e.target.value.toUpperCase())}
                placeholder="CS"
                maxLength={6}
                required
              />
            </label>
            <label>
              Year
              <input
                value={year}
                onChange={(e) => setYear(e.target.value)}
                placeholder="2026"
                inputMode="numeric"
                required
              />
            </label>
            <label>
              Set <span className="muted">(optional)</span>
              <input
                value={set}
                onChange={(e) => setSet(e.target.value)}
                placeholder="1"
                inputMode="numeric"
              />
            </label>
          </div>

          <h2>PDF source</h2>
          <div className="tabs">
            {(
              [
                ['url', 'Paste URL'],
                ['upload', 'Choose file'],
                ['path', 'Local path'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                className={sourceType === value ? 'tab active' : 'tab'}
                onClick={() => setSourceType(value)}
              >
                {label}
              </button>
            ))}
          </div>

          {sourceType === 'url' && (
            <label className="wide">
              Question paper PDF URL
              <input
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://gate2027.iitm.ac.in/static/doc/download/2026/QPs/CS1.pdf"
              />
            </label>
          )}

          {sourceType === 'upload' && (
            <div
              className={`dropzone ${file ? 'filled' : ''}`}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const dropped = e.dataTransfer.files[0];
                if (dropped) setFile(dropped);
              }}
            >
              <input
                id="pdf-file"
                type="file"
                accept="application/pdf,.pdf"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              />
              <label htmlFor="pdf-file">
                {file ? (
                  <>
                    <b>{file.name}</b>
                    <span className="muted">{(file.size / 1024 / 1024).toFixed(1)} MB</span>
                  </>
                ) : (
                  <>
                    <b>Drop a PDF here</b>
                    <span className="muted">or click to choose a file</span>
                  </>
                )}
              </label>
            </div>
          )}

          {sourceType === 'path' && (
            <label className="wide">
              Local PDF path on this machine
              <input
                value={localPath}
                onChange={(e) => setLocalPath(e.target.value)}
                placeholder="D:\papers\CS1.pdf"
              />
              <span className="muted small">
                Use this when the PDF is already on disk and you do not want to upload it.
              </span>
            </label>
          )}
        </section>

        <section className="panel">
          <h2>Processing</h2>
          <p className="muted small">
            Defaults match the CLI pipeline. Raise the scale for small circuit diagrams; use PSM 6
            for old scanned booklets.
          </p>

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
              Crop padding (px)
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
              <input type="checkbox" checked={ocr} onChange={(e) => setOcr(e.target.checked)} />
              OCR every page
            </label>
            <label>
              <input type="checkbox" checked={detect} onChange={(e) => setDetect(e.target.checked)} />
              Detect diagrams (YOLO)
            </label>
            <label>
              <input type="checkbox" checked={crop} onChange={(e) => setCrop(e.target.checked)} />
              Auto-crop candidates
            </label>
          </div>

          <div className="hint">
            Human job: accept or reject crops and name the assets. After that, the AI reads
            <code> approved-assets.json</code> and writes the questions.
          </div>

          <button className="primary big" type="submit" disabled={busy}>
            {busy ? 'Adding…' : 'Add paper & start processing'}
          </button>
        </section>
      </form>
    </div>
  );
}
