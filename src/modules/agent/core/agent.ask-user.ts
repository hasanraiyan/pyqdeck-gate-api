import { tool } from '@langchain/core/tools';
import { interrupt } from '@langchain/langgraph';
import { z } from 'zod';
import { AppError } from '@/common/errors/app-error';
import type { InteractionQuestionSpec } from '@/modules/agent/core/agent.types';

export const interactionIdParam = z.object({
  interactionId: z.string().min(1).max(120),
});

export const interactionOptionSchema = z.object({
  label: z.string().trim().min(1).max(160),
  description: z.string().trim().max(400).optional(),
  value: z.string().trim().min(1).max(160).optional(),
});

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_24H_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export const interactionQuestionSchema = z.object({
  id: z.string().trim().min(1).max(80),
  question: z.string().trim().min(1).max(500),
  description: z.string().trim().max(500).optional(),
  type: z
    .enum([
      'single_select',
      'multi_select',
      'text',
      'textarea',
      'number',
      'slider',
      'rating',
      'date',
      'date_range',
      'time',
      'boolean',
    ])
    .default('text'),
  options: z.array(interactionOptionSchema).max(12).optional(),
  required: z.boolean().default(true),
  allowCustomAnswer: z.boolean().default(false),
  placeholder: z.string().trim().max(160).optional(),
  defaultValue: z.unknown().optional(),
  validation: z
    .object({
      minLength: z.number().int().min(0).max(4_000).optional(),
      maxLength: z.number().int().min(1).max(4_000).optional(),
      min: z.number().optional(),
      max: z.number().optional(),
      step: z.number().positive().optional(),
      unit: z.string().trim().max(24).optional(),
      minDate: z.string().regex(ISO_DATE_RE).optional(),
      maxDate: z.string().regex(ISO_DATE_RE).optional(),
      maxStars: z.number().int().min(3).max(10).optional(),
    })
    .optional(),
});

export const askUserQuestionInputSchema = z
  .object({
    title: z.string().trim().max(160).optional(),
    context: z.string().trim().max(1_000).optional(),
    questions: z.array(interactionQuestionSchema).min(1).max(4),
  })
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < data.questions.length; i++) {
      const q = data.questions[i]!;
      if (seen.has(q.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate question id '${q.id}'`,
          path: ['questions', i, 'id'],
        });
      }
      seen.add(q.id);
      if ((q.type === 'single_select' || q.type === 'multi_select') && (!q.options || q.options.length === 0)) {
        ctx.addIssue({
          code: 'custom',
          message: `Question '${q.id}' of type '${q.type}' requires options`,
          path: ['questions', i, 'options'],
        });
      }
      if (
        q.validation?.minLength !== undefined &&
        q.validation?.maxLength !== undefined &&
        q.validation.minLength > q.validation.maxLength
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `minLength cannot exceed maxLength for '${q.id}'`,
          path: ['questions', i, 'validation'],
        });
      }
      if (
        q.validation?.min !== undefined &&
        q.validation?.max !== undefined &&
        q.validation.min > q.validation.max
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `min cannot exceed max for '${q.id}'`,
          path: ['questions', i, 'validation'],
        });
      }
      if (q.type === 'slider') {
        if (q.validation?.min === undefined || q.validation?.max === undefined) {
          ctx.addIssue({
            code: 'custom',
            message: `Question '${q.id}' of type 'slider' requires validation.min and validation.max`,
            path: ['questions', i, 'validation'],
          });
        } else if (q.validation.min >= q.validation.max) {
          ctx.addIssue({
            code: 'custom',
            message: `slider min must be less than max for '${q.id}'`,
            path: ['questions', i, 'validation'],
          });
        }
      }
      if (
        q.validation?.minDate &&
        q.validation?.maxDate &&
        q.validation.minDate > q.validation.maxDate
      ) {
        ctx.addIssue({
          code: 'custom',
          message: `minDate cannot exceed maxDate for '${q.id}'`,
          path: ['questions', i, 'validation'],
        });
      }
    }
  });

export const submitInteractionAnswerBody = z.object({
  answers: z.record(z.string(), z.unknown()),
  idempotencyKey: z.string().trim().min(1).max(120).optional(),
});

/**
 * Validates structured user answers strictly against the persisted question specs.
 * Separate from HITL approvals — answers can never authorize sensitive actions.
 */
export function validateInteractionAnswers(
  questions: readonly InteractionQuestionSpec[],
  rawAnswers: Record<string, unknown>,
): Record<string, unknown> {
  const allowedIds = new Set(questions.map((q) => q.id));
  for (const key of Object.keys(rawAnswers)) {
    if (!allowedIds.has(key)) {
      throw AppError.badRequest(`Unknown question id '${key}'`);
    }
  }

  const validated: Record<string, unknown> = {};
  for (const q of questions) {
    const val = rawAnswers[q.id];
    const missing = val === undefined || val === null || val === '';
    if (missing) {
      if (q.required) {
        throw AppError.badRequest(`Question '${q.id}' is required`);
      }
      continue;
    }

    const optionValues = new Set(
      (q.options ?? []).map((o) => o.value ?? o.label),
    );

    if (q.type === 'single_select') {
      if (typeof val !== 'string') {
        throw AppError.badRequest(`Question '${q.id}' expects a string selection`);
      }
      if (!optionValues.has(val) && !q.allowCustomAnswer) {
        throw AppError.badRequest(`Invalid option for question '${q.id}'`);
      }
      if (val.length > 500) {
        throw AppError.badRequest(`Answer for '${q.id}' is too long`);
      }
      validated[q.id] = val;
    } else if (q.type === 'multi_select') {
      if (!Array.isArray(val) || val.some((item) => typeof item !== 'string')) {
        throw AppError.badRequest(`Question '${q.id}' expects an array of strings`);
      }
      if (q.required && val.length === 0) {
        throw AppError.badRequest(`Question '${q.id}' requires at least one selection`);
      }
      for (const item of val as string[]) {
        if (!optionValues.has(item) && !q.allowCustomAnswer) {
          throw AppError.badRequest(`Invalid option '${item}' for question '${q.id}'`);
        }
      }
      validated[q.id] = [...new Set(val as string[])];
    } else if (q.type === 'text' || q.type === 'textarea') {
      if (typeof val !== 'string') {
        throw AppError.badRequest(`Question '${q.id}' expects a text string`);
      }
      if (q.validation?.minLength !== undefined && val.length < q.validation.minLength) {
        throw AppError.badRequest(`Answer for '${q.id}' is too short`);
      }
      if (q.validation?.maxLength !== undefined && val.length > q.validation.maxLength) {
        throw AppError.badRequest(`Answer for '${q.id}' is too long`);
      }
      validated[q.id] = val;
    } else if (q.type === 'number' || q.type === 'slider') {
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        throw AppError.badRequest(`Question '${q.id}' expects a valid number`);
      }
      if (q.validation?.min !== undefined && val < q.validation.min) {
        throw AppError.badRequest(`Answer for '${q.id}' is below minimum`);
      }
      if (q.validation?.max !== undefined && val > q.validation.max) {
        throw AppError.badRequest(`Answer for '${q.id}' exceeds maximum`);
      }
      validated[q.id] = val;
    } else if (q.type === 'rating') {
      const maxStars = q.validation?.maxStars ?? 5;
      if (typeof val !== 'number' || !Number.isInteger(val) || val < 1 || val > maxStars) {
        throw AppError.badRequest(`Question '${q.id}' expects an integer rating between 1 and ${maxStars}`);
      }
      validated[q.id] = val;
    } else if (q.type === 'date') {
      if (typeof val !== 'string' || !isValidIsoDate(val)) {
        throw AppError.badRequest(`Question '${q.id}' expects a YYYY-MM-DD date string`);
      }
      if (q.validation?.minDate && val < q.validation.minDate) {
        throw AppError.badRequest(`Date for '${q.id}' is before minimum date`);
      }
      if (q.validation?.maxDate && val > q.validation.maxDate) {
        throw AppError.badRequest(`Date for '${q.id}' is after maximum date`);
      }
      validated[q.id] = val;
    } else if (q.type === 'date_range') {
      if (!val || typeof val !== 'object' || Array.isArray(val)) {
        throw AppError.badRequest(`Question '${q.id}' expects a { start, end } date range object`);
      }
      const range = val as { start?: unknown; end?: unknown };
      if (
        typeof range.start !== 'string' ||
        typeof range.end !== 'string' ||
        !isValidIsoDate(range.start) ||
        !isValidIsoDate(range.end)
      ) {
        throw AppError.badRequest(`Question '${q.id}' expects valid YYYY-MM-DD start and end dates`);
      }
      if (range.start > range.end) {
        throw AppError.badRequest(`Start date cannot be after end date for '${q.id}'`);
      }
      if (q.validation?.minDate && range.start < q.validation.minDate) {
        throw AppError.badRequest(`Start date for '${q.id}' is before minimum date`);
      }
      if (q.validation?.maxDate && range.end > q.validation.maxDate) {
        throw AppError.badRequest(`End date for '${q.id}' is after maximum date`);
      }
      validated[q.id] = { start: range.start, end: range.end };
    } else if (q.type === 'time') {
      if (typeof val !== 'string' || !TIME_24H_RE.test(val)) {
        throw AppError.badRequest(`Question '${q.id}' expects a 24-hour HH:mm time string`);
      }
      validated[q.id] = val;
    } else if (q.type === 'boolean') {
      if (typeof val !== 'boolean') {
        throw AppError.badRequest(`Question '${q.id}' expects a boolean`);
      }
      validated[q.id] = val;
    }
  }

  return validated;
}

/**
 * Generic `ask_user_question` tool backed by LangGraph's native `interrupt()`.
 * Pauses the graph cleanly and resumes when the client submits validated answers.
 */
export function createAskUserQuestionTool() {
  return tool(
    async (input) => {
      const parsed = askUserQuestionInputSchema.parse(input);
      const answer = interrupt({
        kind: 'ask_user_question',
        title: parsed.title,
        context: parsed.context,
        questions: parsed.questions,
      });
      return JSON.stringify({ answers: answer });
    },
    {
      name: 'ask_user_question',
      description:
        'Pause the run and ask the user 1 to 4 structured clarifying questions before proceeding. Never use this for sensitive-action approvals.',
      schema: askUserQuestionInputSchema,
    },
  );
}
