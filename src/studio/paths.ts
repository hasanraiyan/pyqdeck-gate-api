import path from 'node:path';
import { isWorkspaceId } from './model';

/** The studio always runs from the backend repo, via `pnpm gate studio`. */
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const STUDIO_ROOT = path.join(REPO_ROOT, 'work', 'studio');
export const CONTENT_ROOT = path.join(REPO_ROOT, 'content');
export const PUBLIC_ROOT = path.join(REPO_ROOT, 'public');
export const IMAGES_ROOT = path.join(PUBLIC_ROOT, 'images');

export function workspaceDir(id: string): string {
  if (!isWorkspaceId(id)) throw new Error(`Invalid workspace id "${id}"`);
  return path.join(STUDIO_ROOT, id);
}

export function assertInside(base: string, target: string): string {
  const rel = path.relative(base, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path escapes the studio workspace');
  }
  return target;
}

/** Repo-relative, forward slashes: portable in JSON and easy to show in the UI. */
export function toRepoRel(absolute: string): string {
  return path.relative(REPO_ROOT, absolute).replaceAll('\\', '/');
}

export function fromRepoRel(relative: string): string {
  const absolute = path.resolve(REPO_ROOT, relative);
  assertInside(REPO_ROOT, absolute);
  return absolute;
}

export function isInside(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}
