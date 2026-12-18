import { z } from 'zod';

const isoTimestamp = z.string().datetime({ offset: true });

const nonNegativeIntQuery = z
  .string()
  .regex(/^\d{1,15}$/, 'Must be a non-negative integer')
  .transform((v) => Number(v));

const positiveLimitQuery = z
  .string()
  .regex(/^\d{1,4}$/, 'Must be a positive integer')
  .transform((v) => Number(v))
  .refine((v) => v >= 1 && v <= 1000, 'Must be between 1 and 1000');

export const pullQuerySchema = z.object({
  since: isoTimestamp.optional(),
  attemptCursor: nonNegativeIntQuery.optional(),
  attemptLimit: positiveLimitQuery.optional(),
  includeCustom: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});

export type PullQuery = z.infer<typeof pullQuerySchema>;

export const bookmarkSyncSchema = z.object({
  questionId: z.string().min(1).max(200),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
  deletedAt: isoTimestamp.nullable().optional(),
});

export const reviewFlagSyncSchema = z.object({
  questionId: z.string().min(1).max(200),
  flagType: z.string().min(1).max(64),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
  deletedAt: isoTimestamp.nullable().optional(),
});

export const topicProgressSyncSchema = z.object({
  topicId: z.string().min(1).max(200),
  covered: z.boolean(),
  updatedAt: isoTimestamp,
});

export const attemptSyncSchema = z.object({
  clientAttemptId: z.string().min(1).max(128),
  questionId: z.string().min(1).max(200),
  paperCode: z.string().min(1).max(32),
  responseJson: z.string().max(16_384),
  correct: z.boolean().nullable().optional(),
  createdAt: isoTimestamp,
});

export const examSessionSyncSchema = z.object({
  id: z.string().min(1).max(128),
  editionId: z.string().min(1).max(128),
  paperCode: z.string().min(1).max(32),
  sessionType: z.enum(['edition', 'custom']).optional(),
  title: z.string().max(200).nullable().optional(),
  questionIdsJson: z.string().max(50000).nullable().optional(),
  configJson: z.string().max(20000).nullable().optional(),
  startedAt: isoTimestamp,
  durationMinutes: z.number().int().positive().max(600),
  state: z.string().min(1).max(64),
  submittedAt: isoTimestamp.nullable().optional(),
  score: z.number().nullable().optional(),
  maxScore: z.number().nullable().optional(),
  updatedAt: isoTimestamp,
  deletedAt: isoTimestamp.nullable().optional(),
});

export const revisionItemSyncSchema = z.object({
  questionId: z.string().min(1).max(200),
  dueAt: isoTimestamp,
  intervalDays: z.number().int().min(0).max(3650),
  repetitions: z.number().int().min(0).max(1000),
  lastReviewedAt: isoTimestamp.nullable().optional(),
  updatedAt: isoTimestamp,
  deletedAt: isoTimestamp.nullable().optional(),
});

export const examResponseSyncSchema = z.object({
  sessionId: z.string().min(1).max(128),
  questionId: z.string().min(1).max(200),
  responseJson: z.string().max(16_384).nullable().optional(),
  markedForReview: z.boolean(),
  secondsSpent: z.number().int().min(0).max(86_400),
  updatedAt: isoTimestamp,
});

export const preferencesSyncSchema = z.object({
  selectedPapersJson: z.string().max(2048),
  settingsJson: z.string().max(8192),
  updatedAt: isoTimestamp,
});

export const pushBodySchema = z.object({
  bookmarks: z.array(bookmarkSyncSchema).max(500).default([]),
  reviewFlags: z.array(reviewFlagSyncSchema).max(500).default([]),
  topicProgress: z.array(topicProgressSyncSchema).max(500).default([]),
  attempts: z.array(attemptSyncSchema).max(1000).default([]),
  examSessions: z.array(examSessionSyncSchema).max(200).default([]),
  examResponses: z.array(examResponseSyncSchema).max(2000).default([]),
  revisionItems: z.array(revisionItemSyncSchema).max(1000).default([]),
  preferences: preferencesSyncSchema.optional(),
});

export type PushBody = z.infer<typeof pushBodySchema>;
