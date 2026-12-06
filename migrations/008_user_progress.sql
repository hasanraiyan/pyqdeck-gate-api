-- Cloud-synced student study progress, mirroring the on-device Drift tables.

CREATE TABLE user_bookmarks (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question_id text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  deleted_at timestamptz,
  PRIMARY KEY (user_id, question_id)
);

CREATE INDEX idx_user_bookmarks_sync ON user_bookmarks(user_id, updated_at);

CREATE TABLE user_review_flags (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question_id text NOT NULL,
  flag_type text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  deleted_at timestamptz,
  PRIMARY KEY (user_id, question_id, flag_type)
);

CREATE INDEX idx_user_review_flags_sync ON user_review_flags(user_id, updated_at);

CREATE TABLE user_topic_progress (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic_id text NOT NULL,
  covered boolean NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, topic_id)
);

CREATE INDEX idx_user_topic_progress_sync ON user_topic_progress(user_id, updated_at);

CREATE TABLE user_attempts (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_attempt_id text NOT NULL,
  question_id text NOT NULL,
  paper_code text NOT NULL,
  response_json text NOT NULL,
  correct boolean,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, client_attempt_id)
);

CREATE INDEX idx_user_attempts_sync ON user_attempts(user_id, created_at);

CREATE TABLE user_exam_sessions (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  id text NOT NULL,
  edition_id text NOT NULL,
  paper_code text NOT NULL,
  started_at timestamptz NOT NULL,
  duration_minutes integer NOT NULL,
  state text NOT NULL,
  submitted_at timestamptz,
  score double precision,
  max_score double precision,
  updated_at timestamptz NOT NULL,
  deleted_at timestamptz,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX idx_user_exam_sessions_sync ON user_exam_sessions(user_id, updated_at);

CREATE TABLE user_exam_responses (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id text NOT NULL,
  question_id text NOT NULL,
  response_json text,
  marked_for_review boolean NOT NULL DEFAULT false,
  seconds_spent integer NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, session_id, question_id),
  FOREIGN KEY (user_id, session_id) REFERENCES user_exam_sessions(user_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_user_exam_responses_sync ON user_exam_responses(user_id, updated_at);

CREATE TABLE user_preferences (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  selected_papers_json text NOT NULL DEFAULT '[]',
  settings_json text NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL
);
