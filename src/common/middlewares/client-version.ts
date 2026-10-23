import type { Request, RequestHandler } from 'express';
import { versionLabel, type ClientVersionStore } from '@/common/metrics/client-version-store';

/** The health dot polls every few seconds; the docs are for people. Neither is app traffic (FR-VER-04). */
const NOT_COUNTED = /^\/(health(\/|$)|docs(\/|$)|openapi\.json$)/;

/** A route pattern such as `GET /questions/:id`, never a real path, so no id is ever counted (NFR-VER-03). */
const endpointOf = (req: Request) => `${req.method} ${req.route?.path ?? 'unmatched'}`;

/**
 * Counts each request under the app version it announced in `X-App-Version` (FR-VER-03).
 * Advisory only (D-37): it never rejects, delays or changes a response, and it does not
 * echo the header back (NFR-VER-07). Counting happens when the answer is done.
 */
export const clientVersion =
  (store: ClientVersionStore): RequestHandler =>
  (req, res, next) => {
    if (!NOT_COUNTED.test(req.path)) {
      const version = versionLabel(req.get('x-app-version'));
      res.on('finish', () => store.record(version, endpointOf(req)));
    }
    next();
  };
