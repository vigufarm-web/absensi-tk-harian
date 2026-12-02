ALTER TABLE attendance ADD COLUMN night_shift INTEGER NOT NULL DEFAULT 0 CHECK(night_shift IN (0,1));
