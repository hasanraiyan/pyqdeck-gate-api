import { z } from 'zod';

export const threadIdParam = z.object({
  threadId: z.string().min(1).max(120),
});

export const runIdParam = z.object({
  runId: z.string().min(1).max(120),
});

export const listThreadsQuery = z.object({
  agentId: z.string().min(1).max(80).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const createThreadBody = z.object({
  agentId: z.string().min(1).max(80),
  title: z.string().trim().min(1).max(160).optional(),
  mode: z.string().min(1).max(40).optional(),
  state: z.record(z.string(), z.unknown()).optional(),
});

export const updateThreadBody = z
  .object({
    title: z.string().trim().min(1).max(160).optional(),
    pinned: z.boolean().optional(),
    mode: z.string().min(1).max(40).optional(),
    state: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided',
  });

export const chatAttachmentSchema = z.object({
  type: z.literal('image'),
  mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  dataBase64: z.string().min(1).max(7_000_000),
  name: z.string().trim().max(120).optional(),
});

export const startRunBody = z.object({
  message: z.string().trim().min(1).max(16_000),
  mode: z.string().min(1).max(40).optional(),
  state: z.record(z.string(), z.unknown()).optional(),
  clientRequestId: z.string().trim().min(1).max(120).optional(),
  attachments: z.array(chatAttachmentSchema).max(4).optional(),
});

export const streamRunQuery = z.object({
  afterSeq: z.coerce.number().int().min(0).optional(),
});

export const transcribeQuery = z.object({
  language: z.string().trim().min(2).max(16).optional(),
  prompt: z.string().trim().max(400).optional(),
});
