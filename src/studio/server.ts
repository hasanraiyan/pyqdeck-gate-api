import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import express, { type Express } from 'express';
import { errorHandler } from './http';
import { REPO_ROOT } from './paths';
import { createStudioRouter } from './routes';

const DIST = path.join(REPO_ROOT, 'studio', 'dist');

function helpPage(reason: string): string {
  const escaped = reason.replace(/[&<>"]/g, (char) => {
    const map: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
    return map[char] ?? char;
  });
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>Gate Studio</title>
<style>body{font-family:system-ui,sans-serif;background:#0d1117;color:#e6edf3;padding:40px;line-height:1.6}code{background:#161b22;padding:2px 6px;border-radius:4px}pre{background:#161b22;padding:16px;border-radius:8px;overflow:auto}</style>
</head><body>
<h1>Gate Studio is not built yet</h1>
<p>Build the frontend once, then run <code>pnpm gate studio</code> again:</p>
<pre>pnpm studio:build</pre>
<p>Or install the dev dependencies and restart the studio so Vite can serve it:</p>
<pre>pnpm install</pre>
<p>Details: <code>${escaped}</code></p>
</body></html>`;
}

export async function createStudioApp(): Promise<Express> {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    next();
  });
  app.use(express.json({ limit: '2mb' }));

  app.use('/api', createStudioRouter());
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Unknown studio API route.' });
  });

  const mountStatic = () => {
    if (existsSync(path.join(DIST, 'index.html'))) {
      app.use(express.static(DIST));
      app.use((req, res, next) => {
        if (req.method !== 'GET') return next();
        res.sendFile(path.join(DIST, 'index.html'));
      });
    } else {
      app.use((_req, res) => {
        res.status(500).type('html').send(helpPage('studio/dist/index.html is missing'));
      });
    }
  };

  if (process.env.STUDIO_STATIC === '1' || !existsSync(path.join(REPO_ROOT, 'studio', 'src'))) {
    mountStatic();
  } else {
    try {
      const { createServer } = await import('vite');
      const vite = await createServer({
        configFile: path.join(REPO_ROOT, 'studio', 'vite.config.mts'),
        // Middleware mode would otherwise open a second HMR port (24678), which conflicts
        // when an older studio is still running. A manual refresh is fine for this tool.
        server: { middlewareMode: true, hmr: false, ws: false },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } catch (err) {
      // A machine with only production dependencies still gets the built UI.
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[studio] Vite is not available (${reason}); serving the built frontend.`);
      mountStatic();
    }
  }

  app.use(errorHandler);
  return app;
}

export interface StartStudioOptions {
  port: number;
  host: string;
  open?: boolean;
}

export async function startStudio(options: StartStudioOptions): Promise<void> {
  const app = await createStudioApp();
  const url = `http://${options.host}:${options.port}`;
  const server = app.listen(options.port, options.host, () => {
    console.log(`\nGate Studio: ${url}`);
    console.log('Local only. Press Ctrl+C to stop.');
    console.log('Review crops, add assets, then finish for the AI handoff.\n');
    if (options.open) {
      const command =
        process.platform === 'win32'
          ? { file: 'cmd', args: ['/c', 'start', '', url] }
          : process.platform === 'darwin'
            ? { file: 'open', args: [url] }
            : { file: 'xdg-open', args: [url] };
      spawn(command.file, command.args, { detached: true, stdio: 'ignore' }).unref();
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  await new Promise<void>((resolve) => {
    let stopping = false;
    const shutdown = (message: string | undefined, code: number) => {
      if (stopping) return;
      stopping = true;
      if (message) console.log(message);
      process.exitCode = code;
      server.close(() => resolve());
      // SSE and keep-alive sockets would otherwise hold the process open after Ctrl+C.
      server.closeAllConnections();
      setTimeout(() => process.exit(code), 3000).unref();
    };

    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        console.error(
          `Port ${options.port} is already in use. Stop the other Gate Studio or use --port <n>.`,
        );
      } else {
        console.error('[studio] server error:', err);
      }
      shutdown(undefined, 1);
    });

    for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const) {
      process.once(signal, () => shutdown(`\nStopping Gate Studio (${signal})...`, 0));
    }
  });
}
