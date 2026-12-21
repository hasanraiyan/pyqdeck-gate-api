import type { JsonPatchOp } from '@/modules/agent/core/agent.types';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function decodeSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function parsePointer(path: string): string[] {
  if (!path.startsWith('/') || path.length === 1) {
    throw new Error(`Invalid JSON Patch path: '${path}'`);
  }
  const segments = path.slice(1).split('/').map(decodeSegment);
  for (const seg of segments) {
    if (FORBIDDEN_KEYS.has(seg)) {
      throw new Error(`Forbidden JSON Patch path segment: '${seg}'`);
    }
  }
  return segments;
}

function getParentContainer(
  root: Record<string, unknown>,
  segments: string[],
  createMissing: boolean,
): { container: Record<string, unknown> | unknown[]; key: string } {
  let cursor: unknown = root;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    if (Array.isArray(cursor)) {
      const idx = Number.parseInt(seg, 10);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) {
        throw new Error(`Array index out of bounds at '${seg}'`);
      }
      cursor = cursor[idx];
    } else if (cursor && typeof cursor === 'object') {
      const obj = cursor as Record<string, unknown>;
      if (!(seg in obj) || obj[seg] === undefined) {
        if (!createMissing) {
          throw new Error(`Missing intermediate path segment '${seg}'`);
        }
        obj[seg] = {};
      }
      cursor = obj[seg];
    } else {
      throw new Error(`Non-container value at segment '${seg}'`);
    }
  }
  const key = segments[segments.length - 1]!;
  if (!cursor || typeof cursor !== 'object') {
    throw new Error(`Target parent is not an object or array for '${key}'`);
  }
  return { container: cursor as Record<string, unknown> | unknown[], key };
}

/**
 * Safely clones and applies validated RFC 6902 JSON Patch operations
 * (`add`, `replace`, `remove`) to canonical thread state.
 * Rejects prototype-pollution segments and malformed pointers.
 */
export function applyJsonPatch(
  state: Record<string, unknown>,
  ops: readonly JsonPatchOp[],
): Record<string, unknown> {
  const next = structuredClone(state);
  for (const op of ops) {
    if (op.op !== 'add' && op.op !== 'replace' && op.op !== 'remove') {
      throw new Error(`Unsupported JSON Patch operation: '${op.op}'`);
    }
    const segments = parsePointer(op.path);
    const { container, key } = getParentContainer(next, segments, op.op === 'add');

    if (Array.isArray(container)) {
      if (op.op === 'add' && key === '-') {
        container.push(structuredClone(op.value));
        continue;
      }
      const idx = Number.parseInt(key, 10);
      if (!Number.isInteger(idx) || idx < 0) {
        throw new Error(`Invalid array index '${key}' in path '${op.path}'`);
      }
      if (op.op === 'add') {
        if (idx > container.length) throw new Error(`Index ${idx} out of range`);
        container.splice(idx, 0, structuredClone(op.value));
      } else if (op.op === 'replace') {
        if (idx >= container.length) throw new Error(`Index ${idx} out of range`);
        container[idx] = structuredClone(op.value);
      } else {
        if (idx >= container.length) throw new Error(`Index ${idx} out of range`);
        container.splice(idx, 1);
      }
    } else {
      if (op.op === 'add') {
        container[key] = structuredClone(op.value);
      } else if (op.op === 'replace') {
        if (!(key in container)) {
          throw new Error(`Cannot replace missing key '${op.path}'`);
        }
        container[key] = structuredClone(op.value);
      } else {
        delete container[key];
      }
    }
  }
  return next;
}
