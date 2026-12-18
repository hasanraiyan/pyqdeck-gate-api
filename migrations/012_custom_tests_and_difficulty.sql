-- FR-CST-BE-01: Question difficulty tagging.
-- FR-CST-BE-04 / BE-05: Custom test sessions and spaced-repetition revision sync.

ALTER TABLE questions
  ADD COLUMN difficulty text CHECK (difficulty IN ('easy', 'medium', 'hard'));

CREATE INDEX idx_questions_difficulty
  ON questions (difficulty)
  WHERE difficulty IS NOT NULL;

ALTER TABLE user_exam_sessions
  ADD COLUMN session_type text NOT NULL DEFAULT 'edition',
  ADD COLUMN title text,
  ADD COLUMN question_ids_json text,
  ADD COLUMN config_json text;

CREATE TABLE user_revision_items (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  question_id text NOT NULL,
  due_at timestamptz NOT NULL,
  interval_days integer NOT NULL DEFAULT 1,
  repetitions integer NOT NULL DEFAULT 0,
  last_reviewed_at timestamptz,
  updated_at timestamptz NOT NULL,
  deleted_at timestamptz,
  PRIMARY KEY (user_id, question_id)
);

CREATE INDEX idx_user_revision_items_sync
  ON user_revision_items (user_id, updated_at);
