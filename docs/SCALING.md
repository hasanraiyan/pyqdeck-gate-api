# Speed and scaling

What the code does, and what must be set up outside it.

## In the code

- Read answers are cached in memory (`CONTENT_CACHE_TTL_MS`) and sent with `Cache-Control` + ETag (`HTTP_CACHE_MAX_AGE_S`), so apps and CDNs reuse them.
- Images under `/static` are cached for `STATIC_CACHE_MAX_AGE_S` (default 7 days). Give a changed picture a new file name.
- Responses are gzip/brotli compressed. Every response carries `Server-Timing: app;dur=<ms>`.
- Search keeps vectors as `Float32Array` in memory and repeats of a query skip the embedding call.
- On start the server opens a database connection (so the first request does not wait for Neon to wake) and runs `select 1` every `DATABASE_KEEPALIVE_MINUTES` (default 4) while it is awake. It logs a warning when `DATABASE_URL` is a direct Neon address instead of the `-pooler` one.
- `sslmode=require` in `DATABASE_URL` is read as `verify-full` (what `pg` already does), which removes the SSL warning.
- `GET /api/v1/health` is instant; `GET /api/v1/health/db` also queries the database (wakes Neon).

## After importing content

Set `ADMIN_TOKEN` (16+ characters) on the server, then:

```
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<api>/api/v1/admin/cache/clear
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" https://<api>/api/v1/admin/embed   # 202, runs in background
curl        -H "Authorization: Bearer $ADMIN_TOKEN" https://<api>/api/v1/admin/embed   # status
```

`EMBED_ON_START=true` syncs the index 5 seconds after the server starts; `EMBED_INTERVAL_MINUTES=N` repeats it
while the server is awake. A sleeping Render free instance does not run timers: use a scheduler (GitHub Actions
`schedule`, cron-job.org) that calls the endpoint, which also wakes the server.

## Outside the code

1. **Cold starts.** Render free sleeps after 15 min idle. Ping `/api/v1/health/db` every 5 min (UptimeRobot, cron-job.org) or use a paid plan. Use Neon's `-pooler` connection string and keep API and database in one region.
2. **CDN.** Put Cloudflare (free) in front of the API and `/static`. Responses are already `public`, so the edge serves them. After a content change, purge the CDN or wait `HTTP_CACHE_MAX_AGE_S`.
3. **More than one instance.** Each instance has its own memory cache (and its own `/admin/cache/clear`). Rely on the CDN for shared caching, or move the cache to Redis (e.g. Upstash).
4. **Many more questions.** In-memory search is fine for tens of thousands of questions. Beyond that, move vectors to `pgvector` with an HNSW index.
5. **Measure.** Read `Server-Timing` in the browser, and use `pg_stat_statements` / `EXPLAIN ANALYZE` on Neon for slow queries.
