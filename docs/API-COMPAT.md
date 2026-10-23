# Keeping old apps working

Published Android builds cannot be updated by us, so everything they call stays as it is.

## Rules

1. **Only add.** Never remove or rename an endpoint, a field or a query parameter, and never change a status code,
   the `{ data, meta? }` / `{ error }` envelopes, or the type of a field.
2. **New behaviour is opt-in.** It lives in a new endpoint (`/bootstrap`, `/editions/:id/bundle`, `/batch/*`,
   `/content/version`) or behind a new query parameter (`expand=assets`). A request without it gets the same body as always.
3. **Answers stay separate.** Question bodies and bundles never carry answers (FR-API-02, FR-EXM-07). Answers come only from
   `/questions/:id/answer`, `/editions/:id/answer-key` and `/batch/answers`.
4. **Apps ignore keys they do not know,** so adding a key to a *new* response is safe. Adding one to an *old* response is not
   allowed (a test checks key by key).
5. **New apps fall back.** A new app that gets 404 from a new endpoint (older server) uses the old endpoints.

## How it is enforced

`tests/legacy-contract.test.ts` pins the exact keys and status codes of every endpoint old apps call. If it fails, the change
is not backward compatible: move the change into a new endpoint or an opt-in parameter instead of editing the test.

## Retiring something

Send `X-App-Version` from new builds (the app does) and look at the request logs. Only remove an old endpoint when no
supported build still calls it, and announce it in the release notes first.

## Order of a release

Deploy the API first (it only adds), then publish the app that uses it.
