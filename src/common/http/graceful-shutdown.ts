import type { RequestHandler } from 'express';
import type { Server } from 'node:http';

let shuttingDown = false;

/** While the server drains, tell clients on a kept-alive connection to open a new one elsewhere. */
export const closeOnShutdown: RequestHandler = (_req, res, next) => {
  if (shuttingDown) res.setHeader('Connection', 'close');
  next();
};

interface ShutdownOptions {
  server: Server;
  logger: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (obj: object, msg: string) => void;
  };
  /** Runs after the last request is done, e.g. closing the database pool. */
  onClose?: () => Promise<void>;
  /** Give up and exit with 1 after this long. Render waits 30 s before it kills the process. */
  timeoutMs?: number;
  exit?: (code: number) => void;
}

/**
 * Returns the handler for SIGTERM/SIGINT. It stops taking new connections, lets requests that are
 * already running finish, then closes the database and exits. A second signal exits at once.
 */
export function gracefulShutdown({
  server,
  logger,
  onClose,
  timeoutMs = 25_000,
  exit = (code) => process.exit(code),
}: ShutdownOptions) {
  return function shutdown(signal: string) {
    if (shuttingDown) {
      logger.warn(`${signal} received again, exiting now`);
      exit(1);
      return;
    }
    shuttingDown = true;
    logger.info(`${signal} received, finishing open requests`);

    // Connections that are idle (kept alive) would hold server.close() open until their timeout.
    const sweep = setInterval(() => server.closeIdleConnections(), 250);
    const force = setTimeout(() => {
      logger.warn('Open requests did not finish in time, closing them');
      server.closeAllConnections();
      exit(1);
    }, timeoutMs);
    sweep.unref();
    force.unref();

    server.close(async (err) => {
      clearInterval(sweep);
      clearTimeout(force);
      try {
        await onClose?.();
      } catch (closeErr) {
        logger.error({ err: closeErr }, 'Error while closing resources');
        exit(1);
        return;
      }
      if (err) logger.error({ err }, 'Error while closing server');
      exit(err ? 1 : 0);
    });
  };
}

/** Test helper: lets one test file run several shutdowns. */
export function resetShutdownState() {
  shuttingDown = false;
}
