import { z } from 'zod';

const ALLOWED_OFFICIAL_HOSTS = new Set([
  'gate2027.iitm.ac.in',
  'goaps.iitm.ac.in',
  'gate2026.iitg.ac.in',
  'gate2025.iitr.ac.in',
]);

export const OfficialHttpsUrlSchema = z.string().url().refine((raw) => {
  const parsed = new URL(raw);
  return parsed.protocol === 'https:' && ALLOWED_OFFICIAL_HOSTS.has(parsed.hostname);
}, 'URL must use HTTPS on an allowlisted official GATE host');

export const ExamSlotSchema = z.object({
  id: z.string().min(1),
  paperCode: z.string().regex(/^[A-Z]{2}$/),
  sessionCode: z.string().regex(/^[A-Z]{2}[1-9]?$/),
  startAt: z.string().datetime(),
  endAt: z.string().datetime(),
});

export const ExamMilestoneSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  date: z.string().datetime().nullable(),
  status: z.enum([
    'tba',
    'tentative',
    'scheduled',
    'released',
    'completed',
    'postponed',
    'cancelled',
  ]),
  url: OfficialHttpsUrlSchema.nullable(),
});

export const ExamAnnouncementSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  publishedDate: z.string().datetime().nullable(),
  url: OfficialHttpsUrlSchema,
});

export const OfficialLinkItemSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  url: OfficialHttpsUrlSchema,
  iconKey: z.string().min(1).default('link'),
  showOnHome: z.boolean().default(true),
});

export const ExamInfoSchema = z.object({
  schemaVersion: z.number().int().positive(),
  examYear: z.number().int().min(2020).max(2100),
  timezone: z.string().min(1),
  organizer: z.string().min(1),
  officialSite: OfficialHttpsUrlSchema,
  scheduleStatus: z.enum(['tentative', 'final', 'updated']),
  revision: z.string().min(1),
  verifiedAt: z.string().datetime(),
  publishedAt: z.string().datetime().nullable(),
  sources: z.array(OfficialHttpsUrlSchema),
  slots: z.array(ExamSlotSchema),
  milestones: z.array(ExamMilestoneSchema),
  announcements: z.array(ExamAnnouncementSchema),
  officialLinks: z.array(OfficialLinkItemSchema),
});

export const ExamInfoQuerySchema = z.object({
  year: z.coerce.number().int().min(2020).max(2100).optional(),
});

export type ExamInfo = z.infer<typeof ExamInfoSchema>;
