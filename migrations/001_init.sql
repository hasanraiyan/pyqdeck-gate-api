-- Content schema for the read API (SRS section 16, Appendix B).
-- Subjects and topics are canonical: one id is shared by every paper and
-- syllabus version that uses it. A syllabus version keeps its own tree
-- (sections, subjects, topics by id) as authored; question counts are never
-- stored, they are computed when the syllabus is read.

create table papers (
  id         text primary key,
  code       text not null unique,
  name       text not null,
  sort_order int  not null default 0
);

create table editions (
  id                   text primary key,
  paper_code           text not null references papers (code),
  year                 int  not null,
  session              text,
  organising_institute text,
  duration_minutes     int  not null,
  total_questions      int  not null,
  total_marks          double precision not null,
  marking_scheme       jsonb not null,
  unique (paper_code, year, session)
);
create index editions_paper_year on editions (paper_code, year desc);

create table subjects (
  id   text primary key,
  name text not null
);

create table topics (
  id         text primary key,
  subject_id text not null references subjects (id),
  parent_id  text references topics (id),
  name       text not null
);
create index topics_subject on topics (subject_id);
create index topics_parent on topics (parent_id);

-- Which papers a subject appears in (drives the `shared` flag).
create table paper_subjects (
  paper_code text not null references papers (code),
  subject_id text not null references subjects (id),
  primary key (paper_code, subject_id)
);

create table syllabus_versions (
  id         text primary key,
  paper_code text not null references papers (code),
  label      text not null,
  from_year  int  not null,
  to_year    int  not null,
  tree       jsonb not null,
  check (from_year <= to_year)
);
create index syllabus_versions_paper on syllabus_versions (paper_code, to_year desc);

create table documents (
  id                  text primary key,
  kind                text not null check (kind in ('question_paper', 'answer_key', 'syllabus')),
  edition_id          text references editions (id),
  syllabus_version_id text references syllabus_versions (id),
  title               text not null,
  official_url        text not null check (official_url ~ '^https?://'),
  source_page_url     text
);
create index documents_edition on documents (edition_id);
create index documents_syllabus on documents (syllabus_version_id);

create table assets (
  id       text primary key,
  url      text not null,
  width    int,
  height   int,
  alt_text text
);

create table questions (
  id                 text primary key,
  edition_id         text not null references editions (id),
  original_number    int  not null,
  type               text not null check (type in ('MCQ', 'MSQ', 'NAT')),
  marks              double precision not null,
  negative_marks     double precision not null default 0,
  content            jsonb not null,
  options            jsonb not null default '[]',
  source_document_id text references documents (id),
  source_page        int,
  version            int  not null default 1,
  status             text not null default 'published' check (status in ('draft', 'published')),
  unique (edition_id, original_number)
);
create index questions_edition on questions (edition_id, original_number);

create table question_topics (
  question_id text not null references questions (id) on delete cascade,
  topic_id    text not null references topics (id),
  position    int  not null default 0,
  primary key (question_id, topic_id)
);
create index question_topics_topic on question_topics (topic_id);

-- Kept apart from questions so no question query can leak an answer.
create table answers (
  question_id        text primary key references questions (id) on delete cascade,
  answer_key_version int  not null default 1,
  type               text not null check (type in ('MCQ', 'MSQ', 'NAT')),
  correct_options    text[],
  numeric_exact      double precision,
  numeric_min        double precision,
  numeric_max        double precision,
  unit               text,
  precision          int
);
