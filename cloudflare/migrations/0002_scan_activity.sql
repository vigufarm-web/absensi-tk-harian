CREATE TABLE IF NOT EXISTS scan_devices (
  device_key TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES people(id),
  number INTEGER NOT NULL CHECK(number>0),
  UNIQUE(owner_id,number)
) STRICT;

CREATE TABLE IF NOT EXISTS attendance_scans (
  person_id INTEGER NOT NULL,
  day TEXT NOT NULL,
  phase TEXT NOT NULL CHECK(phase IN ('in','out')),
  device_key TEXT NOT NULL REFERENCES scan_devices(device_key),
  gps_key TEXT NOT NULL,
  PRIMARY KEY(person_id,day,phase),
  FOREIGN KEY(person_id,day) REFERENCES attendance(person_id,day)
) STRICT;

CREATE INDEX IF NOT EXISTS attendance_scans_location ON attendance_scans(day,gps_key,device_key);
