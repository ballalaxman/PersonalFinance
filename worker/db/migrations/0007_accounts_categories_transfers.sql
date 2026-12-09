-- Typed accounts and categories, transfers between accounts, and phone push tokens. Idempotent.

CREATE TABLE IF NOT EXISTS accounts (
  id             TEXT    PRIMARY KEY,
  userId         TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name           TEXT    NOT NULL,
  kind           TEXT    NOT NULL CHECK(kind IN ('bank', 'card', 'cash')),
  openingBalance REAL    NOT NULL DEFAULT 0,
  archived       INTEGER NOT NULL DEFAULT 0,
  sortOrder      INTEGER NOT NULL DEFAULT 0,
  createdAt      TEXT    NOT NULL,
  updatedAt      TEXT    NOT NULL,
  UNIQUE(userId, name)
);

CREATE INDEX IF NOT EXISTS idx_accounts_user ON accounts(userId, archived, sortOrder);

CREATE TABLE IF NOT EXISTS categories (
  id        TEXT    PRIMARY KEY,
  userId    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name      TEXT    NOT NULL,
  type      TEXT    NOT NULL CHECK(type IN ('expense', 'income', 'investment')),
  icon      TEXT    NOT NULL DEFAULT 'circle',
  archived  INTEGER NOT NULL DEFAULT 0,
  sortOrder INTEGER NOT NULL DEFAULT 0,
  createdAt TEXT    NOT NULL,
  updatedAt TEXT    NOT NULL,
  UNIQUE(userId, type, name)
);

CREATE INDEX IF NOT EXISTS idx_categories_user ON categories(userId, type, archived, sortOrder);

CREATE TABLE IF NOT EXISTS transfers (
  id            TEXT PRIMARY KEY,
  userId        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date          TEXT NOT NULL,
  fromAccountId TEXT NOT NULL REFERENCES accounts(id),
  toAccountId   TEXT NOT NULL REFERENCES accounts(id),
  amount        REAL NOT NULL CHECK(amount > 0),
  note          TEXT NOT NULL DEFAULT '',
  createdAt     TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_transfers_user_date ON transfers(userId, date DESC, createdAt DESC, id DESC);

CREATE TABLE IF NOT EXISTS expo_push_tokens (
  token       TEXT PRIMARY KEY,
  userId      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  deviceLabel TEXT NOT NULL DEFAULT '',
  createdAt   TEXT NOT NULL,
  updatedAt   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_expo_push_tokens_user ON expo_push_tokens(userId);
