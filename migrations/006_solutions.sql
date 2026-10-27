-- Hints and worked solutions (SRS FR-SOL-01). Kept apart from questions so no question query
-- can leak them by accident (FR-API-02): a client asks for them only when the student wants a
-- nudge or has submitted an answer.
--
-- Both are authored in the content folder next to the question (`hints`, `solution`) and
-- imported with its edition. A question may have hints, a solution, both, or neither.
create table if not exists solutions (
  question_id text primary key references questions (id) on delete cascade,
  -- Easiest first; each hint is a list of content blocks, like question content.
  hints       jsonb not null default '[]',
  -- The worked solution as content blocks; null when none was written.
  body        jsonb,
  version     int   not null default 1,
  updated_at  timestamptz not null default now()
);
