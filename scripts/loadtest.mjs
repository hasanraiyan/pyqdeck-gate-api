#!/usr/bin/env node
// Load test + baseline for the API. Uses autocannon.
//
//   node scripts/loadtest.mjs --url http://localhost:4000
//   node scripts/loadtest.mjs --url https://<api>.onrender.com --duration 10 --connections 10
//   node scripts/loadtest.mjs --url ... --compare loadtest-results/before.json --out loadtest-results/after.json
//
// Options:
//   --url          API origin (default http://localhost:4000)
//   --duration     seconds per scenario (default 10)
//   --connections  parallel connections (default 10)
//   --only         run only scenarios whose name contains this text
//   --search       also test GET /search (costs one embedding call per new query)
//   --out          save results as JSON (default loadtest-results/<timestamp>.json)
//   --compare      earlier JSON file; prints the change in p99 and req/s
//
// IMPORTANT: the API rate-limits each IP (RATE_LIMIT_MAX, default 120/min). Against your own server
// start it with RATE_LIMIT_MAX=1000000 SEARCH_RATE_LIMIT_MAX=1000000. Against production, 429 answers
// are counted on their own and flagged, because they are not speed numbers.

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import autocannon from 'autocannon';

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://localhost:4000' },
    duration: { type: 'string', default: '10' },
    connections: { type: 'string', default: '10' },
    only: { type: 'string' },
    search: { type: 'boolean', default: false },
    out: { type: 'string' },
    compare: { type: 'string' },
  },
});

const base = opt.url.replace(/\/+$/, '');
const api = `${base}/api/v1`;
const duration = Number(opt.duration);
const connections = Number(opt.connections);
const headers = { 'accept-encoding': 'gzip', accept: 'application/json' };
const SLOW_P99_MS = 500;

async function getJson(p) {
  const res = await fetch(`${api}${p}`, { headers });
  if (!res.ok) throw new Error(`${p} answered ${res.status}`);
  return res.json();
}

/** Real ids from the running API, so the test does not depend on seed data. */
async function discover() {
  const papers = (await getJson('/papers')).data;
  const code = papers[0].code;
  const editions = (await getJson(`/papers/${code}`)).data;
  const edition = editions[0];
  const questions = (await getJson(`/editions/${edition.id}/questions?limit=100`)).data;
  const withImage = questions.find((q) => JSON.stringify(q).includes('/static/images/'));
  const image = withImage && JSON.stringify(withImage).match(/\/static\/images\/[\w.-]+/)?.[0];
  return {
    code,
    editionId: edition.id,
    questionIds: questions.map((q) => q.id),
    image,
    year: edition.year,
  };
}

/** One request timed by hand, with the server's own Server-Timing for comparison. */
async function probe(p) {
  const t = performance.now();
  const res = await fetch(`${base}${p}`, { headers });
  await res.arrayBuffer();
  const total = performance.now() - t;
  const app = /app;dur=([\d.]+)/.exec(res.headers.get('server-timing') ?? '')?.[1];
  return { status: res.status, totalMs: Math.round(total), appMs: app ? Number(app) : null };
}

function buildScenarios(d) {
  const q = d.questionIds;
  const pick = (i) => q[i % q.length];
  const s = [
    { name: 'health', path: '/api/v1/health' },
    { name: 'health/db', path: '/api/v1/health/db' },
    { name: 'papers', path: '/api/v1/papers' },
    { name: 'paper editions', path: `/api/v1/papers/${d.code}` },
    { name: 'paper syllabus', path: `/api/v1/papers/${d.code}/syllabus` },
    { name: 'edition', path: `/api/v1/editions/${d.editionId}` },
    { name: 'edition answer-key', path: `/api/v1/editions/${d.editionId}/answer-key` },
    { name: 'edition questions p1', path: `/api/v1/editions/${d.editionId}/questions?limit=20` },
    { name: 'questions p1 (20)', path: '/api/v1/questions?limit=20' },
    { name: 'questions limit=100', path: '/api/v1/questions?limit=100' },
    { name: 'questions deep page', path: '/api/v1/questions?limit=20&page=50' },
    { name: 'questions filter type=MCQ', path: '/api/v1/questions?type=MCQ&limit=20' },
    { name: 'question detail', path: `/api/v1/questions/${pick(0)}` },
    { name: 'question answer', path: `/api/v1/questions/${pick(0)}/answer` },
  ];
  if (d.image) s.push({ name: 'static image', path: d.image });
  if (opt.search) {
    s.push({ name: 'search (same query)', path: '/api/v1/search?q=binary+search+tree' });
    s.push({ name: 'similar questions', path: `/api/v1/questions/${pick(0)}/similar` });
  }
  // A student session: many different questions, so the in-memory cache cannot hide slow queries.
  s.push({
    name: 'MIXED student session',
    requests: [
      { path: '/api/v1/papers' },
      { path: `/api/v1/papers/${d.code}` },
      { path: `/api/v1/editions/${d.editionId}/questions?limit=20` },
      ...q
        .slice(0, 30)
        .flatMap((id) => [
          { path: `/api/v1/questions/${id}` },
          { path: `/api/v1/questions/${id}/answer` },
        ]),
      { path: '/api/v1/questions?limit=20&page=3' },
      { path: `/api/v1/editions/${d.editionId}/answer-key` },
    ],
  });
  return opt.only ? s.filter((x) => x.name.toLowerCase().includes(opt.only.toLowerCase())) : s;
}

function run(scenario) {
  return autocannon({
    url: base,
    connections,
    duration,
    headers,
    ...(scenario.requests
      ? { requests: scenario.requests }
      : { requests: [{ path: scenario.path }] }),
  });
}

function summarise(name, r) {
  const codes = r.statusCodeStats ?? {};
  const limited = codes['429']?.count ?? 0;
  const ok = Object.entries(codes)
    .filter(([c]) => c.startsWith('2') || c.startsWith('3'))
    .reduce((n, [, v]) => n + v.count, 0);
  return {
    name,
    rps: Math.round(r.requests.average),
    p50: r.latency.p50,
    p97_5: r.latency.p97_5,
    p99: r.latency.p99,
    max: r.latency.max,
    ok,
    limited,
    errors: r.errors + r.timeouts,
    bad: r.non2xx - limited,
    mbps: +(r.throughput.average / 1e6).toFixed(2),
  };
}

const pad = (v, n) => String(v).padEnd(n);
const num = (v, n) => String(v).padStart(n);

function printTable(rows, previous) {
  const cmp = (row, key, lowerIsBetter) => {
    const old = previous?.find((x) => x.name === row.name);
    if (!old || !old[key]) return '';
    const pct = Math.round(((row[key] - old[key]) / old[key]) * 100);
    const better = lowerIsBetter ? pct < 0 : pct > 0;
    return pct === 0 ? '' : ` (${pct > 0 ? '+' : ''}${pct}% ${better ? 'better' : 'worse'})`;
  };
  console.log(
    `\n${pad('scenario', 28)}${num('req/s', 8)}${num('p50', 7)}${num('p97.5', 7)}${num('p99', 7)}${num('max', 7)}  notes`,
  );
  console.log('-'.repeat(90));
  for (const r of rows) {
    const notes = [];
    if (r.p99 > SLOW_P99_MS) notes.push('SLOW');
    if (r.limited) notes.push(`${r.limited} rate-limited (429)`);
    if (r.errors) notes.push(`${r.errors} errors/timeouts`);
    if (r.bad) notes.push(`${r.bad} non-2xx`);
    console.log(
      `${pad(r.name, 28)}${num(r.rps, 8)}${num(r.p50, 7)}${num(r.p97_5, 7)}${num(r.p99, 7)}${num(r.max, 7)}  ${notes.join(', ')}${cmp(r, 'p99', true)}${cmp(r, 'rps', false)}`,
    );
  }
  console.log('(latency in ms; p99 above ' + SLOW_P99_MS + ' ms is marked SLOW)');
}

async function main() {
  console.log(`Target ${base}  |  ${connections} connections x ${duration}s per scenario`);

  console.log('\nCold start check (first request, can include Render/Neon wake-up):');
  const cold = await probe('/api/v1/health/db');
  console.log(
    `  /health/db -> ${cold.status} in ${cold.totalMs} ms (server app time ${cold.appMs ?? '?'} ms)`,
  );

  const d = await discover();
  console.log(
    `Discovered paper ${d.code}, edition ${d.editionId}, ${d.questionIds.length} questions`,
  );

  const scenarios = buildScenarios(d);
  const rows = [];
  for (const sc of scenarios) {
    await probe(sc.path ?? sc.requests[0].path); // warm
    process.stdout.write(`Running ${sc.name} ... `);
    const row = summarise(sc.name, await run(sc));
    console.log(`${row.rps} req/s, p99 ${row.p99} ms`);
    rows.push(row);
  }

  let previous;
  if (opt.compare) previous = JSON.parse(fs.readFileSync(opt.compare, 'utf8')).rows;
  printTable(rows, previous);

  if (rows.some((r) => r.limited)) {
    console.log(
      '\nSome requests got 429. Those are the API rate limit, not speed. Raise RATE_LIMIT_MAX on the\n' +
        'server you test (or test locally) for clean numbers.',
    );
  }

  const out =
    opt.out ??
    path.join('loadtest-results', `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(
    out,
    JSON.stringify(
      { at: new Date().toISOString(), url: base, connections, duration, cold, rows },
      null,
      2,
    ),
  );
  console.log(`\nSaved ${out}`);
}

main().catch((e) => {
  console.error(`\nLoad test failed: ${e.message}`);
  process.exit(1);
});
