-- Reading state for the single owner. Times are server milliseconds; the newest write wins.
CREATE TABLE settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE covers (
  slug TEXT PRIMARY KEY,
  cover TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE current_chapters (
  slug TEXT PRIMARY KEY,
  chapter TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE read_marks (
  slug TEXT NOT NULL,
  chapter TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('read', 'unread')),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (slug, chapter)
);

-- Ids of applied changes, so a retried request is accepted without applying it again. `token` is unique
-- per request: a change is applied only by the request whose token was stored with its id.
CREATE TABLE mutations (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);
CREATE INDEX mutations_applied_at ON mutations (applied_at);
