-- Semantic search over questions (docs/SRS-vector-search.md).
-- The embedding is a plain float array, not pgvector's vector(768): the test
-- database (PGlite) has no pgvector. At a few hundred questions the ranking
-- costs single-digit milliseconds. Moving to pgvector later is one column type
-- and one operator; the API does not change.

create table question_embeddings (
  question_id text primary key references questions (id) on delete cascade,
  text        text        not null,
  embedding   double precision[] not null,
  model       text        not null,
  synced_at   timestamptz not null default now()
);

-- Dot product of two float arrays. The provider returns unit-length vectors,
-- so this is the cosine similarity.
create or replace function vec_dot(a double precision[], b double precision[])
returns double precision language sql immutable parallel safe as $$
  select coalesce(sum(a[i] * b[i]), 0)
  from generate_subscripts(a, 1) as g(i)
$$;
