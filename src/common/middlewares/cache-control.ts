import type { RequestHandler } from 'express';

/**
 * Lets apps, browsers and CDNs reuse a GET answer for `maxAgeSeconds`, then serve it
 * stale while they fetch a fresh one. Express adds the ETag, so a later check is a 304.
 * The error handler removes this header, so a failure is never cached.
 */
export const cacheControl =
  (maxAgeSeconds: number): RequestHandler =>
  (req, res, next) => {
    if (maxAgeSeconds > 0 && req.method === 'GET') {
      res.setHeader(
        'Cache-Control',
        `public, max-age=${maxAgeSeconds}, stale-while-revalidate=${maxAgeSeconds * 5}`,
      );
    }
    next();
  };
