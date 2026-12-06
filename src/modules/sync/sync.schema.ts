import { z } from 'zod';

const isoTimestamp = z.string().datetime({ offset: true });

export const pullQuerySchema = z.object({
  since: isoTimestamp.optional(),
});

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
  startedAt: isoTimestamp,
  durationMinutes: z.number().int().positive().max(600),
  state: z.string().min(1).max(64),
  submittedAt: isoTimestamp.nullable().optional(),
  score: z.number().nullable().optional(),
  maxScore: z.number().nullable().optional(),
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
  preferences: preferencesSyncSchema.optional(),
});

export type PushBody = z.infer<typeof pushBodySchema>;
