-- MailBeacon tracking server schema (Cloudflare D1 / SQLite)

CREATE TABLE IF NOT EXISTS emails (
  id          TEXT PRIMARY KEY,
  subject     TEXT    NOT NULL DEFAULT '',
  recipients  TEXT    NOT NULL DEFAULT '[]', -- JSON array of {email, name}
  sent_at     INTEGER NOT NULL,              -- server clock, ms
  track_links INTEGER NOT NULL DEFAULT 1,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS emails_sent ON emails(sent_at);

CREATE TABLE IF NOT EXISTS links (
  email_id TEXT    NOT NULL,
  idx      INTEGER NOT NULL,
  url      TEXT    NOT NULL,
  PRIMARY KEY (email_id, idx)
);

CREATE TABLE IF NOT EXISTS events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  email_id TEXT    NOT NULL,
  type     TEXT    NOT NULL,  -- 'open' | 'click'
  link_idx INTEGER,
  at       INTEGER NOT NULL,  -- server clock, ms
  ua       TEXT,
  ip_hash  TEXT,
  country  TEXT,
  city     TEXT,
  asn      INTEGER,
  org      TEXT,
  source   TEXT,              -- Gmail, Apple Mail, Outlook, ...
  verdict  TEXT    NOT NULL,  -- 'human' | 'bot'
  reason   TEXT
);
CREATE INDEX IF NOT EXISTS events_email ON events(email_id, at);
CREATE INDEX IF NOT EXISTS events_at ON events(at);

-- Moments when the sender's own browser rendered a tracked email.
-- Any hit within 30s of one of these is the sender, not the recipient.
CREATE TABLE IF NOT EXISTS self_views (
  email_id TEXT    NOT NULL,
  at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS self_views_email ON self_views(email_id, at);

CREATE VIEW IF NOT EXISTS events_v AS
SELECT v.*,
  CASE WHEN EXISTS (
    SELECT 1 FROM self_views s
    WHERE s.email_id = v.email_id AND s.at BETWEEN v.at - 30000 AND v.at + 30000
  ) THEN 'self' ELSE v.verdict END AS final
FROM events v;
