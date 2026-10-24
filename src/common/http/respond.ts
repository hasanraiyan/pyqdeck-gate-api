import type { Response } from 'express';

export interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

export type Meta = PageMeta | Record<string, unknown>;

/**
 * 200 with the standard `{ data, meta? }` envelope. `extra` adds sibling keys (for example
 * `assets`), which only opt-in requests ask for, so existing responses keep their exact shape.
 */
export function ok<T>(
  res: Response,
  data: T,
  meta?: Meta,
  extra?: Record<string, unknown>,
) {
  return res.status(200).json({ data, ...(meta ? { meta } : {}), ...extra });
}

/** 201 with the standard envelope. */
export function created<T>(res: Response, data: T) {
  return res.status(201).json({ data });
}

/** 204 with no body. */
export function noContent(res: Response) {
  return res.status(204).end();
}
