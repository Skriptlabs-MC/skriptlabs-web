-- Times are Unix seconds.

-- Last good copy of each registry file. A NULL body means that the registry has no such file.
CREATE TABLE registry_files (
  path TEXT PRIMARY KEY,
  body TEXT, -- base64, so that every byte survives
  checked_at INTEGER NOT NULL
) WITHOUT ROWID;

-- One row per package, so that a page never has to scan servers or reviews.
CREATE TABLE stats (
  package TEXT PRIMARY KEY,
  downloads INTEGER NOT NULL DEFAULT 0,
  servers INTEGER NOT NULL DEFAULT 0, -- counted by the hourly job
  rating REAL,
  reviews INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE servers (
  id TEXT PRIMARY KEY,
  skpm TEXT NOT NULL,
  skript TEXT NOT NULL,
  server TEXT NOT NULL,
  packages TEXT NOT NULL, -- JSON object from package to version. One row keeps a report at one billed write.
  seen_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE users (
  id INTEGER PRIMARY KEY, -- GitHub user id
  login TEXT NOT NULL COLLATE NOCASE
);
CREATE INDEX users_login ON users (login);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX sessions_user_id ON sessions (user_id);
CREATE INDEX sessions_expires_at ON sessions (expires_at);

CREATE TABLE reviews (
  package TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (package, user_id)
) WITHOUT ROWID;
CREATE INDEX reviews_user_id ON reviews (user_id);
