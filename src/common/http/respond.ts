import type { Response } from 'express';

export interface PageMeta {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
}

/** 200 with the standard `{ data, meta? }` envelope. */
export function ok<T>(res: Response, data: T, meta?: PageMeta) {
  return res.status(200).json(meta ? { data, meta } : { data });
}

/** 201 with the standard envelope. */
export function created<T>(res: Response, data: T) {
  return res.status(201).json({ data });
}

/** 204 with no body. */
export function noContent(res: Response) {
  return res.status(204).end();
}
