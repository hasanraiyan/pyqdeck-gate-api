import http from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import { closeOnShutdown, gracefulShutdown } from '@/common/http/graceful-shutdown';

const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

describe('gracefulShutdown', () => {
  it('lets a running request finish, then closes resources and exits 0', async () => {
    const app = express();
    app.use(closeOnShutdown);
    app.get('/slow', (_req, res) => {
      setTimeout(() => res.json({ data: 'done' }), 300);
    });
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    const { port } = server.address() as AddressInfo;

    const order: string[] = [];
    const exited = new Promise<number>((resolve) => {
      const shutdown = gracefulShutdown({
        server,
        logger,
        onClose: async () => {
          order.push('closed resources');
        },
        exit: (code) => resolve(code),
      });
      // Starts the slow request, then asks the server to stop while it is still running.
      const agent = new http.Agent({ keepAlive: true });
      http
        .get({ port, path: '/slow', agent }, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => order.push(`response ${res.statusCode} ${body}`));
        })
        .on('error', () => order.push('request failed'));
      setTimeout(() => shutdown('SIGTERM'), 50);
    });

    expect(await exited).toBe(0);
    expect(order).toEqual(['response 200 {"data":"done"}', 'closed resources']);

    // Nothing listens any more.
    await expect(
      new Promise((resolve, reject) => {
        http.get({ port, path: '/slow' }, resolve).on('error', reject);
      }),
    ).rejects.toThrow();
  });
});
