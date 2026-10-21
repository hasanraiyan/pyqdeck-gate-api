import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const HEADER = 'x-request-id';
const MAX_LENGTH = 100;

/**
 * Reuses a sane incoming `x-request-id` (e.g. from a gateway) or creates one,
 * and echoes it back on the response so clients can quote it in bug reports.
 * Used as pino-http's `genReqId`, so it also appears in every log line.
 */
export function genRequestId(req: IncomingMessage, res: ServerResponse): string {
  const incoming = req.headers[HEADER];
  const id =
    typeof incoming === 'string' && incoming.length > 0 && incoming.length <= MAX_LENGTH
      ? incoming
      : randomUUID();
  res.setHeader(HEADER, id);
  return id;
}
