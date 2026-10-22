-- What the last import wrote, so the next one can skip content that did not change.
create table if not exists content_hashes (
  kind text not null,
  id text not null,
  hash text not null,
  imported_at timestamptz not null default now(),
  primary key (kind, id)
);
