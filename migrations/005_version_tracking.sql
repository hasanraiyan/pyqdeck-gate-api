-- App version tracking (SRS "App version headers, usage metrics and the update check").
-- Counts only: no IP, no user agent, no ids (NFR-VER-03).

-- One row per UTC day. Requests are counted in memory and added here every few minutes.
create table if not exists api_metric_days (
  day         date primary key,
  total       bigint not null default 0,
  by_version  jsonb  not null default '{}',
  by_endpoint jsonb  not null default '{}',
  updated_at  timestamptz not null default now()
);

-- The update policy the app asks for (FR-VER-07). One row; empty means "no policy".
create table if not exists app_config (
  id                      smallint primary key default 1 check (id = 1),
  min_app_version         text not null default '',
  recommended_app_version text not null default '',
  updated_at              timestamptz not null default now()
);
insert into app_config (id) values (1) on conflict (id) do nothing;
