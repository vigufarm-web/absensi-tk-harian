CREATE TABLE IF NOT EXISTS face_challenges (
  proof_hash TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK(purpose IN ('attendance','check','enroll','shift')),
  direction INTEGER NOT NULL CHECK(direction IN (0,1)),
  person_id INTEGER REFERENCES people(id),
  expires INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS face_challenges_expiry ON face_challenges(expires);
CREATE TABLE IF NOT EXISTS face_enrollments (
  person_id INTEGER PRIMARY KEY REFERENCES people(id)
) STRICT;
