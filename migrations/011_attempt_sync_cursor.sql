-- Add a commit-safe per-user change sequence to user_attempts for incremental sync.

CREATE TABLE user_sync_cursors (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_attempt_seq bigint NOT NULL DEFAULT 0
);

ALTER TABLE user_attempts
  ADD COLUMN sync_seq bigint;

WITH ranked AS (
  SELECT
    user_id,
    client_attempt_id,
    ROW_NUMBER() OVER (
      PARTITION BY user_id
      ORDER BY created_at ASC, client_attempt_id ASC
    ) AS seq
  FROM user_attempts
)
UPDATE user_attempts ua
SET sync_seq = ranked.seq
FROM ranked
WHERE ua.user_id = ranked.user_id
  AND ua.client_attempt_id = ranked.client_attempt_id;

ALTER TABLE user_attempts
  ALTER COLUMN sync_seq SET NOT NULL;

INSERT INTO user_sync_cursors (user_id, last_attempt_seq)
SELECT user_id, COALESCE(MAX(sync_seq), 0)
FROM user_attempts
GROUP BY user_id
ON CONFLICT (user_id) DO UPDATE SET
  last_attempt_seq = GREATEST(user_sync_cursors.last_attempt_seq, EXCLUDED.last_attempt_seq);

CREATE INDEX idx_user_attempts_sync_seq ON user_attempts(user_id, sync_seq);
