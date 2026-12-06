-- Identity, device sessions, refresh credentials, and single-use challenge markers.
-- Follows Dialo's website-free Google ID token + Ed25519 access JWT + rotating refresh token pattern.

CREATE TABLE users (
  id uuid PRIMARY KEY,
  issuer text NOT NULL,
  subject_digest bytea NOT NULL,
  email text,
  display_name text,
  picture_url text,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (issuer, subject_digest)
);

CREATE TABLE device_sessions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client text NOT NULL CHECK (client IN ('android', 'desktop', 'web')),
  device_label text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE INDEX idx_device_sessions_user_id ON device_sessions(user_id);

CREATE TABLE refresh_credentials (
  token_digest bytea PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES device_sessions(id) ON DELETE CASCADE,
  issued_at timestamptz NOT NULL,
  used_at timestamptz
);

CREATE INDEX idx_refresh_credentials_session_id ON refresh_credentials(session_id);

CREATE TABLE used_challenges (
  nonce_digest bytea PRIMARY KEY,
  expires_at timestamptz NOT NULL
);

CREATE INDEX idx_used_challenges_expires_at ON used_challenges(expires_at);
