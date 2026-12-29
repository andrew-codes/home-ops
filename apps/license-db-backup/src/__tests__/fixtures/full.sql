PRAGMA defer_foreign_keys=TRUE;
CREATE TABLE IF NOT EXISTS "d1_migrations"(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(1,'0001_initial.sql','2026-12-28 17:08:11');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(2,'0002_controller_checks.sql','2026-12-28 17:08:11');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(3,'0003_helpers.sql','2026-12-28 17:08:11');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(4,'0004_calendar.sql','2026-12-28 17:08:12');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(5,'0005_waiting_groups.sql','2026-12-28 17:08:12');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(6,'0006_accounts.sql','2026-12-28 17:08:12');
INSERT INTO "d1_migrations" ("id","name","applied_at") VALUES(7,'0007_release_parts.sql','2026-12-28 17:08:13');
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
INSERT INTO "controllers" ("id","project_code","secret_hash","secret_confirmed","approval","first_seen_at","last_seen_at","secret_refused_at","overflow","account_id") VALUES('000FFF100001','1a2b3c4d','9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',1,'approved',1798000200,1798200000,NULL,0,'acct-1');
INSERT INTO "controllers" ("id","project_code","secret_hash","secret_confirmed","approval","first_seen_at","last_seen_at","secret_refused_at","overflow","account_id") VALUES('000FFF100002','5e6f7a8b',NULL,0,'pending',1798000300,1798200100,NULL,0,NULL);
INSERT INTO "controllers" ("id","project_code","secret_hash","secret_confirmed","approval","first_seen_at","last_seen_at","secret_refused_at","overflow","account_id") VALUES('000FFF100003','9c0d1e2f','60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752',1,'approved',1798000400,1798200200,NULL,0,'acct-2');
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
INSERT INTO "entitlements" ("controller_id","driver","version","trial_started_at","trial_days","licensed_at","moved_at","moved_to","lease_until") VALUES('000FFF100001','calendar','1.2.0',1798000200,14,1798100000,NULL,NULL,1800700000);
INSERT INTO "entitlements" ("controller_id","driver","version","trial_started_at","trial_days","licensed_at","moved_at","moved_to","lease_until") VALUES('000FFF100001','steam','1.0.0',1798000200,14,NULL,NULL,NULL,1799200000);
INSERT INTO "entitlements" ("controller_id","driver","version","trial_started_at","trial_days","licensed_at","moved_at","moved_to","lease_until") VALUES('000FFF100003','calendar','1.2.0',1798000400,14,NULL,NULL,NULL,1799300000);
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
INSERT INTO "releases" ("driver","version","sha256","file_name","manifest","signature","key_id","received_at") VALUES('calendar','1.2.0','2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae','calendar.c4z','{"name":"calendar","notes":"Fixes; keeps the day''s events"}','c2lnbmF0dXJl','e86c5e9c5dab122f',1798000500);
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
INSERT INTO "settings" ("key","value") VALUES('trial_days',14);
INSERT INTO "settings" ("key","value") VALUES('public',0);
INSERT INTO "settings" ("key","value") VALUES('waiting_kept',1000);
INSERT INTO "settings" ("key","value") VALUES('new_per_address',10);
INSERT INTO "settings" ("key","value") VALUES('accounts_open',0);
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
INSERT INTO "accounts" ("id","email","created_at","last_sign_in_at") VALUES('acct-1','owner@example.com',1798000000,1798100000);
INSERT INTO "accounts" ("id","email","created_at","last_sign_in_at") VALUES('acct-2','dealer@example.net',1798000100,NULL);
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
INSERT INTO "sqlite_sequence" ("name","seq") VALUES('d1_migrations',7);
CREATE UNIQUE INDEX calendar_signins_state ON calendar_signins (state_hash) WHERE state_hash IS NOT NULL;
CREATE INDEX calendar_signins_controller ON calendar_signins (controller_id, created_at);
CREATE INDEX controllers_waiting ON controllers (overflow, first_seen_at) WHERE approval = 'pending';
CREATE INDEX controllers_silent ON controllers (last_seen_at) WHERE approval = 'pending';
CREATE INDEX new_controller_counts_hour ON new_controller_counts (hour_start);
CREATE INDEX helper_tries_hour ON helper_tries (hour_start);
CREATE INDEX account_sessions_account ON account_sessions (account_id);
CREATE INDEX controllers_account ON controllers (account_id) WHERE account_id IS NOT NULL;
CREATE INDEX mail_counts_hour ON mail_counts (hour_start);