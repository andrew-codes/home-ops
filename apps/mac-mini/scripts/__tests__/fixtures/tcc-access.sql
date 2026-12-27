-- The access table of the system privacy database on macOS 27.3.1, as its sqlite3 printed the
-- schema. The rows are made up in the shape macOS writes them, where an auth_value of 2 is a grant
-- and 0 a refusal. Screen Sharing's agent holds both grants, as after the switch; another app holds
-- a grant and a refusal of the same services, and a third a grant of another service.
CREATE TABLE access (
  service        TEXT        NOT NULL,
  client         TEXT        NOT NULL,
  client_type    INTEGER     NOT NULL,
  auth_value     INTEGER     NOT NULL,
  auth_reason    INTEGER     NOT NULL,
  auth_version   INTEGER     NOT NULL,
  csreq          BLOB,
  policy_id      INTEGER,
  indirect_object_identifier_type    INTEGER,
  indirect_object_identifier         TEXT NOT NULL DEFAULT 'UNUSED',
  indirect_object_code_identity      BLOB,
  flags          INTEGER,
  last_modified  INTEGER     NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
  pid            INTEGER,
  pid_version    INTEGER,
  boot_uuid      TEXT NOT NULL DEFAULT 'UNUSED',
  last_reminded  INTEGER     NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
  one_time_reprompt_eligible INTEGER,
  reminder_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (service, client, client_type, indirect_object_identifier),
  FOREIGN KEY (policy_id) REFERENCES policies(id) ON DELETE CASCADE ON UPDATE CASCADE
);
INSERT INTO access (service, client, client_type, auth_value, auth_reason, auth_version, indirect_object_identifier, flags, last_modified) VALUES
  ('kTCCServiceAccessibility', 'com.example.helper', 0, 2, 4, 1, 'UNUSED', 0, 1700000000),
  ('kTCCServicePostEvent', 'com.apple.screensharing.agent', 0, 2, 4, 1, 'UNUSED', 0, 1700000300),
  ('kTCCServicePostEvent', 'com.example.recorder', 0, 0, 4, 1, 'UNUSED', 0, 1700000100),
  ('kTCCServiceScreenCapture', 'com.apple.screensharing.agent', 0, 2, 4, 1, 'UNUSED', 0, 1700000400),
  ('kTCCServiceScreenCapture', 'com.example.recorder', 0, 2, 4, 1, 'UNUSED', 0, 1700000200);
