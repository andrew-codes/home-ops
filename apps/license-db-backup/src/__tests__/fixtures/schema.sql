PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE IF NOT EXISTS "d1_migrations"(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
CREATE TABLE controllers (
  id TEXT PRIMARY KEY,
  project_code TEXT NOT NULL UNIQUE,
  secret_hash TEXT,
  secret_confirmed INTEGER NOT NULL DEFAULT 0,
  approval TEXT NOT NULL CHECK (approval IN ('pending', 'approved', 'blocked')),
  first_seen_at INTEGER NOT NULL,
  -- Once a secret is confirmed only authenticated requests set it. A self-serve move needs it to be 7 days old.
  last_seen_at INTEGER NOT NULL,
  secret_refused_at INTEGER
, overflow INTEGER NOT NULL DEFAULT 0, account_id TEXT REFERENCES accounts (id));
CREATE TABLE entitlements (
  controller_id TEXT NOT NULL REFERENCES controllers (id),
  driver TEXT NOT NULL,
  version TEXT,
  trial_started_at INTEGER,
  trial_days INTEGER,
  licensed_at INTEGER,
  moved_at INTEGER,
  moved_to TEXT,
  lease_until INTEGER,
  PRIMARY KEY (controller_id, driver)
);
CREATE TABLE releases (
  driver TEXT NOT NULL,
  version TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  file_name TEXT NOT NULL,
  manifest TEXT NOT NULL,
  signature TEXT NOT NULL,
  key_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (driver, version)
);
CREATE TABLE dealer_links (
  token_hash TEXT PRIMARY KEY,
  driver TEXT NOT NULL,
  version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);
CREATE TABLE controller_checks (
  controller_id TEXT PRIMARY KEY REFERENCES controllers (id) ON DELETE CASCADE,
  report TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE TABLE helper_codes (
  code_hash TEXT PRIMARY KEY,
  controller_id TEXT NOT NULL REFERENCES controllers (id) ON DELETE CASCADE,
  driver TEXT NOT NULL,
  version TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE helper_links (
  token_hash TEXT PRIMARY KEY,
  controller_id TEXT NOT NULL REFERENCES controllers (id) ON DELETE CASCADE,
  driver TEXT NOT NULL,
  version TEXT NOT NULL,
  system TEXT NOT NULL,
  processor TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE helper_tries (
  address TEXT PRIMARY KEY,
  hour_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE TABLE calendar_signins (
  code_hash TEXT PRIMARY KEY,
  controller_id TEXT NOT NULL REFERENCES controllers (id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  -- The controller's PKCE challenge, which is a hash and no use without the verifier only the controller holds.
  challenge TEXT NOT NULL,
  -- The hash of the state sent to the provider, until the person returns. NULL before they go on and after they return.
  state_hash TEXT,
  -- The hash of the cookie set in the browser that went on, which the return must carry: a link sent to someone else's
  -- browser does not finish a sign-in that began in this one.
  browser_hash TEXT,
  -- NULL until the person returns: {"code": "..."} or {"error": "..."}.
  result TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE new_controller_counts (
  address TEXT PRIMARY KEY,
  hour_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  -- In lower case, so one mailbox is one account.
  email TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_sign_in_at INTEGER
);
CREATE TABLE account_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE account_codes (
  browser_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  -- The account that held the address when the code was saved, so deleting it ends the sign-in too. Null for a new sign-up.
  account_id TEXT,
  -- The deletions of an account the service had committed when the request was admitted: a deletion after that ends the code.
  deletions INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE registration_codes (
  controller_id TEXT PRIMARY KEY REFERENCES controllers (id) ON DELETE CASCADE,
  -- The install secret of the enrollment that showed the code. A controller id is reused when a house is pushed out and
  -- comes back, and a code must never register that later house.
  secret_hash TEXT NOT NULL,
  code_hash TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE mail_counts (
  address TEXT PRIMARY KEY,
  hour_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE TABLE release_parts (
  upload TEXT NOT NULL,
  kind TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (upload, kind, sha256)
);
DELETE FROM sqlite_sequence;
CREATE UNIQUE INDEX calendar_signins_state ON calendar_signins (state_hash) WHERE state_hash IS NOT NULL;
CREATE INDEX calendar_signins_controller ON calendar_signins (controller_id, created_at);
CREATE INDEX controllers_waiting ON controllers (overflow, first_seen_at) WHERE approval = 'pending';
CREATE INDEX controllers_silent ON controllers (last_seen_at) WHERE approval = 'pending';
CREATE INDEX new_controller_counts_hour ON new_controller_counts (hour_start);
CREATE INDEX helper_tries_hour ON helper_tries (hour_start);
CREATE INDEX account_sessions_account ON account_sessions (account_id);
CREATE INDEX controllers_account ON controllers (account_id) WHERE account_id IS NOT NULL;
CREATE INDEX mail_counts_hour ON mail_counts (hour_start);