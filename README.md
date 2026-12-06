# pyqdeck-gate-api

Backend API for the PYQDeck Gate apps. Express 5 + TypeScript, managed with pnpm.

## Getting started

```bash
pnpm install
cp .env.example .env
pnpm dev          # http://localhost:4000/api/v1/health
```

Requires Node 22+ (CI uses 24).

## Scripts

| Script           | What it does                                |
| ---------------- | ------------------------------------------- |
| `pnpm dev`       | Run with hot reload (tsx)                   |
| `pnpm build`     | Compile to `dist/` and resolve `@/` aliases |
| `pnpm start`     | Run the compiled server                     |
| `pnpm test`      | Run vitest + supertest                      |
| `pnpm lint`      | ESLint                                      |
| `pnpm typecheck` | `tsc --noEmit`                              |
| `pnpm format`    | Prettier                                    |

## Database

PostgreSQL 15+. Start one locally with `docker compose up -d`, set `DATABASE_URL` in `.env`, then:

```bash
pnpm gate db migrate   # runs migrations/*.sql that have not run yet
pnpm gate import --publish   # loads the files in content/ (see CONTENT.md)
```

Tests do not need a database: they run the same migrations on PGlite (Postgres in-process).
`seed/` only feeds the tests.

## Endpoints (read-only, under /api/v1)

`/papers`, `/papers/:code`, `/papers/:code/syllabus[?version=]`, `/papers/:code/syllabus/versions`,
`/editions/:id`, `/editions/:id/questions`, `/editions/:id/answer-key`, `/editions/:id/documents`,
`/syllabus-versions/:id/documents`, `/questions` (filters, page, limit), `/questions/:id`,
`/questions/:id/answer`, `/assets/:id`, `/documents/:id/download` (redirect).
The contract is SRS Appendix B in the app repo.

Fewer round trips (added, never replacing the endpoints above; see `docs/API-COMPAT.md`):
`/bootstrap[?papers=CS,DA]` (papers + editions + syllabus versions + latest syllabus), `/editions/:id/bundle`
(edition + documents + all questions + images), `/batch/questions?ids=`, `/batch/answers?ids=` (up to 100 ids),
`/content/version` (fingerprint for on-device caches), and `?expand=assets` on `/questions`, `/questions/:id`,
`/editions/:id/questions`, `/search` and `/batch/questions` to get the images next to the questions.

App versions: the app sends `X-App-Version` (`1.6.3`) and `X-App-Build` (`10`) on every request. They are advisory only.
Requests are counted per UTC day, app version and route pattern in memory and written to `api_metric_days` every
5 minutes (counts only, no IP or ids; `/health` and the docs are not counted; builds without the header count as
`legacy`). `GET /app-config` serves the update policy. Read and set both with the CLI:

```
pnpm gate metrics [days]                                     # requests per day and per app version
pnpm gate app-config show
pnpm gate app-config set --min 1.6.0 --recommended 1.7.0     # "" switches a part off
```

Interactive docs: `/api/v1/docs` (Swagger UI). The machine-readable spec is `/api/v1/openapi.json` (OpenAPI 3.1),
built from the same zod schemas that validate requests. Generate a typed client from it, for example
`npx openapi-typescript https://<api>/api/v1/openapi.json -o api.d.ts`. A test fails when a route and the spec drift apart,
so a new endpoint must be added to `src/modules/docs/openapi.ts`.

## Public MCP server (read-only, no sign-in)

`POST /mcp` speaks MCP over Streamable HTTP (stateless). It has no auth: both tools only read what
the REST API already serves to everyone, and the normal rate limit applies.

| Tool              | Actions (`action` + `level`)                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `browse_syllabus` | `list` paper / version, `get` paper / subject / topic, `search`                                               |
| `browse_content`  | `list` edition, `get` edition / question / answer / answer_key, `search` question, `semantic_search` question |

To give it its own domain (for example `gate.mcp.pyqdeck.in`), add that domain to the same Render
service and set `MCP_DOMAIN=gate.mcp.pyqdeck.in`. That host then answers MCP at `/` and `/mcp` and
nothing else, `/mcp` is off on the API domain, and the REST API stays on the API domain. Without
`MCP_DOMAIN`, `/mcp` works on any host.

Answers (and the answer key) are included. Write tools (`manage_*` with create / read / update /
patch / delete / bulk_*) are not part of this server.

## Deploy (free: Render + Neon)

1. **Database:** create a free Postgres project at neon.com and copy its connection string
   (`postgresql://...?sslmode=require`).
2. **Load the schema and placeholder content once, from your computer:**
   `DATABASE_URL="<neon string>" pnpm gate db migrate && DATABASE_URL="<neon string>" pnpm gate import --publish`
3. **API:** on render.com choose New, Blueprint, pick this repo. Set `DATABASE_URL` to the Neon
   string when asked. The `Dockerfile` runs new migrations on every start.
4. Check `https://<service>.onrender.com/api/v1/health`, then build the app with
   `--dart-define=API_BASE_URL=https://<service>.onrender.com/api/v1`.

Free limits: Render sleeps the API after 15 minutes without traffic (the first request after
that takes up to a minute). Neon suspends the database after 5 idle minutes (a few seconds to
wake). Neither expires.

## Configuration

All settings come from environment variables, validated with zod at startup
(`src/config/env.ts`). The server refuses to start if one is invalid. See
`.env.example` for the full list.

## Project structure

```
src/
  config/        env validation, logger
  common/
    errors/      AppError (client-safe errors)
    http/        response helpers (ok, created, noContent)
    middlewares/ error handler, not found, validate
    utils/       pagination, request id
  modules/       one folder per feature (see below)
  routes.ts      mounts module routers under /api/v1
  app.ts         builds the Express app
  server.ts      starts the server, graceful shutdown
tests/           integration tests (supertest)
```

Imports use the `@/` alias for `src/` (for example `@/common/http/respond`).

## Adding a module

Create `src/modules/<name>/` with the same layers as `health`:

- `<name>.routes.ts` declares routes and attaches `validate(...)`
- `<name>.controller.ts` reads the request and calls the service, replies with `ok()` / `created()`
- `<name>.service.ts` business logic, no Express types
- `<name>.repository.ts` data access (added once the database is chosen)
- `<name>.schema.ts` zod schemas for body, query and params

Then mount the router in `src/routes.ts`.

## API conventions

- Base path `/api/v1`.
- Success: `{ "data": ... }`, lists also carry `"meta": { page, limit, total, totalPages }`.
- Errors: `{ "error": { "code", "message", "details?", "requestId" } }`.
- Every error, including `429` (`RATE_LIMITED`, with `Retry-After`) and `503`, has this shape (a test checks it).
- Every response has an `x-request-id` header, readable from browser apps (CORS exposes it). Send one to correlate across
  services; otherwise one is generated. It also appears in logs.
- List endpoints use `paginationQuerySchema` (`?page=1&limit=20`, max 100).

## Not built yet

Database layer, authentication, OpenAPI docs and deployment come after the SRS.

### Email sign-in and Play review

Set the server-only `AUTH_EMAIL_API_KEY` and `AUTH_EMAIL_FROM` to a Resend API key and verified sender. The Docker entry point applies the email-code migration on startup. Email sign-in uses short-lived codes and the same device sessions and sync API as Google sign-in. The two sign-in methods create separate cloud accounts even if the addresses match.

Before submitting an Android release:

- On a fresh release install, test guest access, Google sign-in, email sign-in with a delivered code, and cloud sync.
- Use disposable accounts with sample progress to verify deletion from Settings and from `https://api.gate.pyqdeck.in/static/delete-account.html`. Check that old sessions stop working and cloud progress is gone.
- In Play Console, complete **App content → Data safety**, declare the actual data collected for optional sync, and enter the public deletion URL. Confirm the published privacy policy at `/static/privacy.md` matches those declarations.
- In **App content → Sign-in details**, give reviewers a dedicated test Google account and instructions for opening **Settings → Sync now**. Include how they can access the test mailbox to read the email sign-in code without contacting you for a verification prompt. Keep reviewer credentials in Play Console.
