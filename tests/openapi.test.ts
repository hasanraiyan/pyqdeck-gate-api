import type { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { createApiRouter } from '@/routes';
import { operations } from '@/modules/docs/openapi';

const app = createApp({ adminToken: 'secret' });

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

describe('GET /api/v1/openapi.json', () => {
  it('is an OpenAPI 3.1 document with named schemas', async () => {
    const res = await request(app).get('/api/v1/openapi.json');

    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.1.0');
    expect(res.body.servers).toEqual([{ url: '/api/v1' }]);
    expect(Object.keys(res.body.components.schemas)).toEqual(
      expect.arrayContaining(['Paper', 'Edition', 'Question', 'Answer', 'Error', 'PageMeta']),
    );
  });

  it('only points at schemas that exist', async () => {
    const res = await request(app).get('/api/v1/openapi.json');
    const known = new Set(Object.keys(res.body.components.schemas));
    const refs = [...JSON.stringify(res.body).matchAll(/#\/components\/schemas\/(\w+)/g)].map(
      (m) => m[1]!,
    );

    expect(refs.length).toBeGreaterThan(0);
    for (const name of refs) expect(known.has(name), name).toBe(true);
  });

  it('describes query and path parameters from the zod schemas', async () => {
    const res = await request(app).get('/api/v1/openapi.json');
    const search = res.body.paths['/search'].get.parameters as Json[];
    const questions = res.body.paths['/questions'].get.parameters as Json[];
    const byId = (res.body.paths['/questions/{id}'].get.parameters as Json[]).filter(
      (p) => p.in === 'path',
    );

    expect(search.find((p) => p.name === 'q')).toMatchObject({ in: 'query', required: true });
    expect(questions.map((p) => p.name)).toEqual(
      expect.arrayContaining(['paper', 'year', 'type', 'page', 'limit']),
    );
    expect(byId).toEqual([expect.objectContaining({ name: 'id', in: 'path', required: true })]);
  });

  it('describes the assets object of every endpoint that accepts expand=assets', async () => {
    const res = await request(app).get('/api/v1/openapi.json');
    for (const path of [
      '/questions',
      '/questions/{id}',
      '/editions/{id}/questions',
      '/search',
      '/batch/questions',
    ]) {
      const body = res.body.paths[path].get.responses['200'].content['application/json'].schema;
      expect(body.properties.assets, path).toMatchObject({
        type: 'object',
        additionalProperties: { $ref: '#/components/schemas/Asset' },
      });
      expect(body.required, path).toEqual(['data']);
    }
  });

  it('gives every operation a unique operationId and an error response', async () => {
    const res = await request(app).get('/api/v1/openapi.json');
    const ids: string[] = [];
    for (const methods of Object.values<Json>(res.body.paths)) {
      for (const op of Object.values<Json>(methods)) {
        ids.push(op.operationId);
        expect(op.responses['429']).toBeDefined();
        expect(op.responses['500']).toBeDefined();
      }
    }
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('GET /api/v1/docs', () => {
  it('serves the Swagger UI page with a CSP that allows only its CDN', async () => {
    const res = await request(app).get('/api/v1/docs');

    expect(res.status).toBe(200);
    expect(res.type).toBe('text/html');
    expect(res.text).toContain('swagger-ui-bundle.js');
    expect(res.headers['content-security-policy']).toContain('https://cdn.jsdelivr.net');
    expect(res.headers['content-security-policy']).not.toContain(
      "script-src 'self' 'unsafe-inline'",
    );

    const init = await request(app).get('/api/v1/docs/init.js');
    expect(init.status).toBe(200);
    expect(init.text).toContain('openapi.json');
  });
});

describe('spec and routes stay in step', () => {
  /** Every `router.get(...)` path, found by walking the Express router stack. */
  function routePaths(router: Router): string[] {
    const found: string[] = [];
    const walk = (stack: Json[], prefix: string) => {
      for (const layer of stack) {
        if (layer.route) {
          for (const method of Object.keys(layer.route.methods)) {
            found.push(`${method} ${prefix}${layer.route.path}`);
          }
        } else if (layer.handle?.stack) {
          // Only the health router is mounted under a path; the others are mounted at the root.
          const isHealth = layer.handle.stack.some((l: Json) => l.route?.path === '/');
          walk(layer.handle.stack, isHealth ? '/health' : prefix);
        }
      }
    };
    walk((router as unknown as { stack: Json[] }).stack, '');
    return found;
  }

  const toOpenApi = (p: string) => p.replace(/:(\w+)/g, '{$1}').replace(/(.)\/$/, '$1');

  it('documents every route the server has', () => {
    const router = createApiRouter(
      () => {
        throw new Error('not used');
      },
      undefined,
      { adminToken: 'secret' },
    );
    const documented = new Set(operations.map((o) => `${o.method} ${o.path}`));
    const missing = routePaths(router)
      .map((p) => {
        const [method, path] = p.split(' ');
        return `${method} ${toOpenApi(path!)}`;
      })
      // The docs routes describe themselves.
      .filter((p) => !/ \/(docs|openapi\.json)/.test(p))
      .filter((p) => !documented.has(p));

    expect(missing).toEqual([]);
  });

  it('does not document a route that does not exist', async () => {
    await Promise.all(
      operations.map(async (op) => {
        const path = op.path.replace(/\{\w+\}/g, 'x');
        const agent = request(app);
        const res = await agent[op.method](`/api/v1${path}`).set('Authorization', 'Bearer nope');
        expect(res.body?.error?.message ?? '', `${op.method} ${op.path}`).not.toMatch(/^Route /);
      }),
    );
  }, 30000);
});
