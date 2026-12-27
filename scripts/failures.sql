CREATE TABLE IF NOT EXISTS failures (
  hour_utc INTEGER NOT NULL,
  version TEXT NOT NULL,
  category TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (hour_utc, version, category)
);
