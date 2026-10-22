import { Router } from 'express';
import { buildOpenApi } from '@/modules/docs/openapi';

const SWAGGER_UI = 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.17.14';

const page = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>PYQDeck Gate API</title>
    <link rel="stylesheet" href="${SWAGGER_UI}/swagger-ui.css" />
  </head>
  <body>
    <div id="ui"></div>
    <script src="${SWAGGER_UI}/swagger-ui-bundle.js"></script>
    <script src="docs/init.js"></script>
  </body>
</html>
`;

const init = `window.ui = SwaggerUIBundle({ url: 'openapi.json', dom_id: '#ui', deepLinking: true });\n`;

/** `GET /openapi.json` and the Swagger UI page at `GET /docs`. Mounted at /api/v1. */
export function createDocsRouter() {
  const router = Router();
  const spec = buildOpenApi();
  const shortCache = 'public, max-age=300';

  router.get('/openapi.json', (_req, res) => {
    res.set('Cache-Control', shortCache).json(spec);
  });

  // The page loads Swagger UI from a CDN, so it gets its own, wider Content-Security-Policy.
  router.get('/docs', (_req, res) => {
    res
      .set('Cache-Control', shortCache)
      .set(
        'Content-Security-Policy',
        "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'",
      )
      .type('html')
      .send(page);
  });
  router.get('/docs/init.js', (_req, res) => {
    res.set('Cache-Control', shortCache).type('js').send(init);
  });

  return router;
}
