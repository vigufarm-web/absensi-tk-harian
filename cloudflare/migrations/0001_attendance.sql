CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL, division TEXT NOT NULL, photo TEXT NOT NULL, bank TEXT,
  registered_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','active','inactive','returned')),
  note TEXT, card TEXT UNIQUE, pin_salt TEXT, pin_hash TEXT,
  pending_key TEXT UNIQUE
) STRICT;

CREATE INDEX IF NOT EXISTS people_active_bank ON people(bank) WHERE status='active';
CREATE INDEX IF NOT EXISTS people_active_name ON people(name COLLATE NOCASE) WHERE status='active';

CREATE TABLE IF NOT EXISTS attendance (
  person_id INTEGER NOT NULL REFERENCES people(id), day TEXT NOT NULL,
  in_at INTEGER NOT NULL, out_at INTEGER, action_id TEXT NOT NULL,
  PRIMARY KEY(person_id,day), CHECK(out_at IS NULL OR out_at>=in_at)
) STRICT;

CREATE INDEX IF NOT EXISTS attendance_day ON attendance(day);

CREATE TABLE IF NOT EXISTS office (
  slot INTEGER PRIMARY KEY CHECK(slot=1),
  lat REAL NOT NULL, lng REAL NOT NULL, radius REAL NOT NULL, revision TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS corrections (
  id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL, day TEXT NOT NULL,
  previous_out INTEGER, new_out INTEGER NOT NULL, reason TEXT NOT NULL,
  actor TEXT NOT NULL, time INTEGER NOT NULL, change_id TEXT NOT NULL UNIQUE,
  FOREIGN KEY(person_id,day) REFERENCES attendance(person_id,day)
) STRICT;

CREATE INDEX IF NOT EXISTS corrections_person_day ON corrections(person_id,day);

CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, expires INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions(expires);

CREATE TABLE IF NOT EXISTS limits (
  key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS limits_expiry ON limits(expires);
