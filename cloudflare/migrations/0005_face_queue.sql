CREATE TABLE IF NOT EXISTS face_queue (
  id INTEGER PRIMARY KEY,
  proof_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK(purpose IN ('attendance','check','enroll')),
  person_id INTEGER REFERENCES people(id),
  direction INTEGER NOT NULL CHECK(direction IN (0,1)),
  state TEXT NOT NULL CHECK(state IN ('waiting','capture','processing')),
  expires INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS face_queue_expiry ON face_queue(expires);
