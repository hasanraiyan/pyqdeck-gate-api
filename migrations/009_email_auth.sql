CREATE TABLE email_auth_codes (
  email_digest bytea NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('sign_in', 'delete_account')),
  id uuid NOT NULL,
  code_digest bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  sent_at timestamptz NOT NULL,
  attempts_left integer NOT NULL,
  PRIMARY KEY (email_digest, purpose)
);
CREATE INDEX idx_email_auth_codes_expiry ON email_auth_codes (expires_at);
CREATE INDEX idx_users_email_lower ON users (lower(email));
