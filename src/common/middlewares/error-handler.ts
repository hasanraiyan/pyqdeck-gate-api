import type { ErrorRequestHandler } from 'express';
import { AppError } from '@/common/errors/app-error';
import { isProduction } from '@/config/env';

interface AgentErrorLike {
  name: 'AgentError';
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
}

// `@hasanraiyan/agent-core` bundles its Express adapter separately, so errors thrown
// by the adapter are instances of a different AgentError class copy than the root
// export. Match structurally instead of using `instanceof`.
function isAgentError(err: unknown): err is AgentErrorLike {
  if (typeof err !== 'object' || err === null) return false;
  const candidate = err as Partial<AgentErrorLike>;
  return (
    candidate.name === 'AgentError' &&
    typeof candidate.statusCode === 'number' &&
    typeof candidate.code === 'string' &&
    typeof candidate.message === 'string'
  );
}

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  res.removeHeader('Cache-Control');

  if (err instanceof AppError) {
    if (err.headers) res.set(err.headers);
    res.status(err.statusCode).json({
      error: { code: err.code, message: err.message, details: err.details, requestId: req.id },
    });
    return;
  }

  if (isAgentError(err)) {
    res.status(err.statusCode).json({
      error: { code: err.code, message: err.message, details: err.details, requestId: req.id },
    });
    return;
  }

  // Malformed JSON bodies etc. surface from body-parser with a 4xx status.
  const status = (err as { status?: number }).status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res
      .status(status)
      .json({ error: { code: 'BAD_REQUEST', message: 'Invalid request', requestId: req.id } });
    return;
  }

  req.log.error({ err }, 'Unhandled error');
  res.status(500).json({
    error: {
      requestId: req.id,
      code: 'INTERNAL_ERROR',
      message: isProduction ? 'Something went wrong' : String((err as Error)?.message ?? err),
    },
  });
};
