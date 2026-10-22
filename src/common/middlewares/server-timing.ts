import type { RequestHandler, Response } from 'express';

/** Adds `Server-Timing: app;dur=<ms>` so the time spent in this server shows in browser dev tools. */
export const serverTiming: RequestHandler = (_req, res, next) => {
  const start = process.hrtime.bigint();
  const writeHead = res.writeHead;
  res.writeHead = function (this: Response, ...args: Parameters<Response['writeHead']>) {
    if (!this.headersSent) {
      const ms = Number(process.hrtime.bigint() - start) / 1e6;
      this.setHeader('Server-Timing', `app;dur=${ms.toFixed(1)}`);
    }
    return writeHead.apply(this, args);
  } as Response['writeHead'];
  next();
};
