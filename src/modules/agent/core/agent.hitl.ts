import { z } from 'zod';
import type {
  ApprovalDecisionPayload,
  ApprovalDecisionType,
  ApprovalStatus,
} from '@/modules/agent/core/agent.types';

const SENSITIVE_KEY_RE = /(secret|token|password|passwd|api[-_]?key|authorization|cookie|private[-_]?key)/i;
const MAX_PREVIEW_STRING = 500;
const MAX_PREVIEW_DEPTH = 4;

/**
 * Produces a client-safe, redacted preview of tool arguments before storing or
 * streaming an approval request (Issue #13 security requirement).
 */
export function redactArgsPreview(
  input: unknown,
  depth = 0,
): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(key)) {
      out[key] = '[REDACTED]';
      continue;
    }
    out[key] = redactValue(val, depth + 1);
  }
  return out;
}

function redactValue(val: unknown, depth: number): unknown {
  if (depth > MAX_PREVIEW_DEPTH) return '[TRUNCATED]';
  if (typeof val === 'string') {
    return val.length > MAX_PREVIEW_STRING
      ? `${val.slice(0, MAX_PREVIEW_STRING)}…`
      : val;
  }
  if (val === null || typeof val === 'number' || typeof val === 'boolean') {
    return val;
  }
  if (Array.isArray(val)) {
    return val.slice(0, 20).map((item) => redactValue(item, depth + 1));
  }
  if (typeof val === 'object') {
    return redactArgsPreview(val, depth);
  }
  return String(val);
}

export const approvalIdParam = z.object({
  approvalId: z.string().min(1).max(120),
});

export const approvalDecisionBody = z.object({
  type: z.enum(['approve', 'edit', 'reject', 'respond']),
  editedArgs: z.record(z.string(), z.unknown()).optional(),
  message: z.string().trim().max(2_000).optional(),
  idempotencyKey: z.string().trim().min(1).max(120).optional(),
});

export function statusForDecision(type: ApprovalDecisionType): Exclude<ApprovalStatus, 'pending'> {
  switch (type) {
    case 'approve':
      return 'approved';
    case 'edit':
      return 'edited';
    case 'reject':
      return 'rejected';
    case 'respond':
      return 'responded';
  }
}

/**
 * Maps a validated application decision to the native LangGraph / Deep Agents
 * resume payload passed to `new Command({ resume })`.
 */
export function buildNativeHitlResumePayload(
  decision: ApprovalDecisionPayload,
  toolName: string,
): Record<string, unknown> {
  if (decision.type === 'approve') {
    return { decisions: [{ type: 'approve' }] };
  }
  if (decision.type === 'edit') {
    return {
      decisions: [
        {
          type: 'edit',
          editedAction: {
            name: toolName,
            args: decision.editedArgs ?? {},
          },
        },
      ],
    };
  }
  if (decision.type === 'reject') {
    return {
      decisions: [
        {
          type: 'reject',
          ...(decision.message ? { message: decision.message } : {}),
        },
      ],
    };
  }
  return {
    decisions: [
      {
        type: 'respond',
        message: decision.message ?? '',
      },
    ],
  };
}
