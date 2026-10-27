import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import type { Job } from '../types';

export function Progress({
  job: initial,
  onDone,
  onCancel,
}: {
  job: Job;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [job, setJob] = useState<Job>(initial);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    setJob(initial);
  }, [initial]);

  useEffect(() => {
    const source = new EventSource(`/api/jobs/${encodeURIComponent(job.id)}/events`);
    const update = (event: MessageEvent<string>) => {
      try {
        setJob(JSON.parse(event.data) as Job);
      } catch {
        // Ignore a malformed line; the next event will replace the snapshot.
      }
    };
    const done = (event: MessageEvent<string>) => {
      update(event);
      source.close();
      window.setTimeout(() => doneRef.current(), 120);
    };
    source.addEventListener('snapshot', update as unknown as EventListener);
    source.addEventListener('progress', update as unknown as EventListener);
    source.addEventListener('log', update as unknown as EventListener);
    source.addEventListener('done', done as unknown as EventListener);
    return () => source.close();
  }, [job.id]);

  const progress = job.progress;
  const percent = progress ? Math.round((progress.page / Math.max(1, progress.total)) * 100) : job.status === 'done' ? 100 : 0;
  const running = job.status === 'running';

  return (
    <section className={`job-panel ${job.status}`}>
      <div className="job-head">
        <div>
          <b>
            {running
              ? `Processing page ${progress?.page ?? 0} of ${progress?.total ?? '?'}`
              : job.status === 'done'
                ? 'Processing finished'
                : job.status === 'cancelled'
                  ? 'Processing cancelled'
                  : 'Processing failed'}
          </b>
          {progress && (
            <span className="muted small">
              {' '}
              · {progress.detectionsCount ?? 0} diagrams · {progress.cropsCount ?? 0} crops ·{' '}
              {progress.ocrLength ?? 0} OCR chars
            </span>
          )}
        </div>
        {running && (
          <button
            className="ghost danger"
            onClick={() => {
              void api.cancelJob(job.id);
              onCancel();
            }}
          >
            Cancel
          </button>
        )}
      </div>

      <div className="progress-track large">
        <div className="progress-fill" style={{ width: `${percent}%` }} />
      </div>

      {job.error && <div className="banner error compact">{job.error}</div>}

      {job.log.length > 0 && (
        <pre className="job-log">{job.log.slice(-7).join('\n')}</pre>
      )}
    </section>
  );
}
