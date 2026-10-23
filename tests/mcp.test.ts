import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { seededDb } from './test-db';

type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any

let app: ReturnType<typeof createApp>;
let close: () => Promise<void>;

beforeAll(async () => {
  const seeded = await seededDb();
  close = () => seeded.pg.close();
  app = createApp({ db: seeded.db });
}, 60_000);
afterAll(() => close());

/** The endpoint answers as a server-sent event (or plain JSON); both carry one JSON-RPC message. */
const parse = (text: string): Json => {
  const data = text.split('\n').find((l) => l.startsWith('data:'));
  return JSON.parse(data ? data.slice(5) : text);
};

let nextId = 1;
const rpc = async (method: string, params: Json = {}) => {
  const res = await request(app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .set('MCP-Protocol-Version', '2025-06-18')
    .buffer(true)
    .parse((r, done) => {
      let text = '';
      r.setEncoding('utf8');
      r.on('data', (c) => (text += c));
      r.on('end', () => done(null, text));
    })
    .send({ jsonrpc: '2.0', id: nextId++, method, params });
  return { status: res.status, body: parse(res.body as string) };
};

/** Calls a tool with no Authorization header and returns the structured answer. */
async function call(name: string, args: Json) {
  const res = await rpc('tools/call', { name, arguments: args });
  expect(res.status).toBe(200);
  return res.body.result as Json;
}

describe('public MCP endpoint', () => {
  it('lists exactly the two read-only tools, without a token', async () => {
    const res = await rpc('tools/list');
    expect(res.status).toBe(200);
    const tools = res.body.result.tools as Json[];
    expect(tools.map((t) => t.name).sort()).toEqual(['browse_content', 'browse_syllabus']);
    for (const t of tools) expect(t.annotations.readOnlyHint).toBe(true);
  });

  it('lists papers and reads a syllabus tree', async () => {
    const papers = await call('browse_syllabus', { action: 'list', level: 'paper' });
    expect(papers.structuredContent.papers.map((p: Json) => p.code)).toEqual(['CS', 'EC', 'ME']);
    const tree = await call('browse_syllabus', { action: 'get', level: 'paper', paper: 'CS' });
    expect(tree.structuredContent.sections.length).toBeGreaterThan(0);
  });

  it('finds a subject and a topic by name and by id', async () => {
    const tree = (await call('browse_syllabus', { action: 'get', level: 'paper', paper: 'CS' }))
      .structuredContent;
    const subject = tree.sections[0].subjects[0];
    const found = await call('browse_syllabus', {
      action: 'get',
      level: 'subject',
      paper: 'CS',
      id: subject.id,
    });
    expect(found.structuredContent.subject.id).toBe(subject.id);
    const hits = await call('browse_syllabus', {
      action: 'search',
      paper: 'CS',
      query: subject.name.slice(0, 4),
    });
    expect(hits.structuredContent.count).toBeGreaterThan(0);
  });

  it('tells the model what to fix when an input is missing or unknown', async () => {
    const missing = await call('browse_syllabus', { action: 'get', level: 'paper' });
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/'paper' is required/);
    const unknown = await call('browse_syllabus', {
      action: 'get',
      level: 'topic',
      paper: 'CS',
      id: 'nope',
    });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/No topic 'nope'/);
  });

  it('searches questions, pages them and reads their answers', async () => {
    const list = await call('browse_content', { action: 'list', level: 'edition', paper: 'CS' });
    expect(list.structuredContent.editions.map((e: Json) => e.year)).toEqual([2026, 2025]);

    const found = await call('browse_content', {
      action: 'search',
      level: 'question',
      paper: 'CS',
      year: 2025,
      limit: 3,
    });
    const body = found.structuredContent;
    expect(body.count).toBe(3);
    expect(body.has_more).toBe(true);
    expect(body.next_page).toBe(2);
    expect(JSON.stringify(body)).not.toMatch(/correctOptions/);

    const ids = body.questions.map((q: Json) => q.id);
    const withAnswers = await call('browse_content', {
      action: 'get',
      level: 'question',
      ids,
      include_answers: true,
    });
    expect(withAnswers.structuredContent.questions[0].answer.questionId).toBe(ids[0]);

    const answers = await call('browse_content', { action: 'get', level: 'answer', ids });
    expect(answers.structuredContent.count).toBe(3);
  });

  it('returns the answer key of an edition', async () => {
    const key = await call('browse_content', {
      action: 'get',
      level: 'answer_key',
      id: 'ed_cs_2025',
    });
    expect(key.structuredContent.count).toBe(10);
  });

  it('rejects an unsupported action and level pair, and bad arguments', async () => {
    const pair = await call('browse_content', { action: 'list', level: 'answer' });
    expect(pair.isError).toBe(true);
    const bad = await call('browse_content', { action: 'search', level: 'question', limit: 999 });
    expect(bad.isError).toBe(true);
  });

  it('keeps the REST API and its limiter working next to it', async () => {
    expect((await request(app).get('/api/v1/papers')).status).toBe(200);
  });
});
