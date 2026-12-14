import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { ExamInfoSchema } from '@/modules/exam-info/exam-info.schema';

const app = createApp();

describe('GET /api/v1/exam-info', () => {
  it('returns the verified GATE 2027 exam info and ETag', async () => {
    const res = await request(app).get('/api/v1/exam-info');

    expect(res.status).toBe(200);
    expect(res.headers.etag).toBeTruthy();
    expect(res.headers['cache-control']).toContain('max-age=300');

    const parsed = ExamInfoSchema.parse(res.body.data);
    expect(parsed.examYear).toBe(2027);
    expect(parsed.organizer).toBe('IIT Madras');
    expect(parsed.slots).toHaveLength(35);
    expect(parsed.officialLinks.length).toBeGreaterThanOrEqual(10);

    // ETag conditional request returns 304 Not Modified
    const cached = await request(app)
      .get('/api/v1/exam-info?year=2027')
      .set('If-None-Match', res.headers.etag as string);
    expect(cached.status).toBe(304);
  });

  it('returns 404 for an unavailable exam year', async () => {
    const res = await request(app).get('/api/v1/exam-info?year=2099');
    expect(res.status).toBe(404);
  });
});
