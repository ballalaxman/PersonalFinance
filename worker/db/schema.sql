-- FinTrack D1 Schema
-- Idempotent: safe to run on an already-initialised database.

-- ─── Users ──────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS users (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL UNIQUE,
  name         TEXT NOT NULL DEFAULT '',
  passwordHash TEXT NOT NULL,
  createdAt    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- ─── Transactions ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS transactions (
  id          TEXT    PRIMARY KEY,
  userId      TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date        TEXT    NOT NULL,
  merchant    TEXT    NOT NULL,
  category    TEXT    NOT NULL DEFAULT 'Needs review',
  amount      REAL    NOT NULL,
  type        TEXT    NOT NULL CHECK(type IN ('expense', 'income', 'investment')),
  account     TEXT    NOT NULL DEFAULT 'Imported account',
  tags        TEXT    NOT NULL DEFAULT '[]',
  receipt     INTEGER NOT NULL DEFAULT 0,
  source      TEXT    NOT NULL,
  fingerprint TEXT    NOT NULL,
  createdAt   TEXT    NOT NULL,
  -- fingerprint is unique per user, not globally
  UNIQUE(userId, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_transactions_user     ON transactions(userId);
CREATE INDEX IF NOT EXISTS idx_transactions_date     ON transactions(userId, date);
CREATE INDEX IF NOT EXISTS idx_transactions_page     ON transactions(userId, date DESC, createdAt DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_transactions_merchant ON transactions(userId, merchant);
CREATE INDEX IF NOT EXISTS idx_transactions_category ON transactions(userId, category);
CREATE INDEX IF NOT EXISTS idx_transactions_account  ON transactions(userId, account);
CREATE INDEX IF NOT EXISTS idx_transactions_created  ON transactions(userId, createdAt);

-- ─── Tags ────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS tags (
  userId    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  PRIMARY KEY (userId, name)
);

CREATE INDEX IF NOT EXISTS idx_tags_user ON tags(userId);

-- ─── Rules ───────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS rules (
  id        TEXT    PRIMARY KEY,
  userId    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  whenText  TEXT    NOT NULL,
  thenText  TEXT    NOT NULL,
  enabled   INTEGER NOT NULL DEFAULT 1,
  createdAt TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rules_user ON rules(userId);

-- ─── Settings ────────────────────────────────────────────────────────────────
-- Compound PK so each user has their own independent settings namespace.

CREATE TABLE IF NOT EXISTS settings (
  userId    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key       TEXT NOT NULL,
  value     TEXT NOT NULL,
  updatedAt TEXT NOT NULL,
  PRIMARY KEY (userId, key)
);

CREATE INDEX IF NOT EXISTS idx_settings_user ON settings(userId);

-- ─── Documents ───────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS documents (
  id        TEXT    PRIMARY KEY,
  userId    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename  TEXT    NOT NULL,
  mimeType  TEXT    NOT NULL,
  size      INTEGER NOT NULL,
  objectKey TEXT    NOT NULL UNIQUE,
  status    TEXT    NOT NULL,
  source    TEXT    NOT NULL,
  createdAt TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(userId);

-- Receipt file attached to a transaction (at most one). Removing either side removes the link.
CREATE TABLE IF NOT EXISTS transaction_receipts (
  transactionId TEXT PRIMARY KEY REFERENCES transactions(id) ON DELETE CASCADE,
  documentId    TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  userId        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_transaction_receipts_document ON transaction_receipts(documentId);
CREATE INDEX IF NOT EXISTS idx_transaction_receipts_user     ON transaction_receipts(userId);

-- Recurring schedules are normalized because each due occurrence needs its own
-- idempotency, reconciliation, and notification state.
CREATE TABLE IF NOT EXISTS recurring_schedules (
  id               TEXT    PRIMARY KEY,
  userId           TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name             TEXT    NOT NULL,
  transactionType  TEXT    NOT NULL CHECK(transactionType IN ('expense', 'income', 'investment')),
  category         TEXT    NOT NULL,
  amount           REAL    NOT NULL CHECK(amount > 0),
  account          TEXT,
  cadence          TEXT    NOT NULL CHECK(cadence IN ('weekly', 'biweekly', 'monthly', 'quarterly', 'annual')),
  startDate        TEXT    NOT NULL,
  dayOfMonth       INTEGER CHECK(dayOfMonth IS NULL OR (dayOfMonth BETWEEN 1 AND 31)),
  nextDueDate      TEXT    NOT NULL,
  endDate          TEXT,
  active           INTEGER NOT NULL DEFAULT 1,
  notifyDaysBefore INTEGER NOT NULL DEFAULT 0 CHECK(notifyDaysBefore IN (0, 1, 3, 7)),
  createdAt        TEXT    NOT NULL,
  updatedAt        TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recurring_schedules_user
  ON recurring_schedules(userId);
CREATE INDEX IF NOT EXISTS idx_recurring_schedules_due
  ON recurring_schedules(active, nextDueDate, userId);

CREATE TABLE IF NOT EXISTS recurring_occurrences (
  id                 TEXT PRIMARY KEY,
  userId             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scheduleId         TEXT NOT NULL REFERENCES recurring_schedules(id) ON DELETE CASCADE,
  dueDate            TEXT NOT NULL,
  expectedAmount     REAL NOT NULL CHECK(expectedAmount > 0),
  status             TEXT NOT NULL CHECK(status IN ('pending', 'confirmed', 'skipped', 'postponed')),
  transactionId      TEXT REFERENCES transactions(id),
  postponedUntil     TEXT,
  notificationSentAt TEXT,
  createdAt          TEXT NOT NULL,
  resolvedAt         TEXT,
  UNIQUE(scheduleId, dueDate)
);

CREATE INDEX IF NOT EXISTS idx_recurring_occurrences_user
  ON recurring_occurrences(userId);
CREATE INDEX IF NOT EXISTS idx_recurring_occurrences_schedule
  ON recurring_occurrences(userId, scheduleId, dueDate);
CREATE INDEX IF NOT EXISTS idx_recurring_occurrences_status
  ON recurring_occurrences(userId, status, dueDate);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          TEXT PRIMARY KEY,
  userId      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint    TEXT NOT NULL,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  deviceLabel TEXT NOT NULL DEFAULT '',
  lastFailure TEXT,
  createdAt   TEXT NOT NULL,
  updatedAt   TEXT NOT NULL,
  UNIQUE(userId, endpoint)
);

CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user
  ON push_subscriptions(userId);

-- ─── Habits ──────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS habits (
  id            TEXT    PRIMARY KEY,
  userId        TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name          TEXT    NOT NULL,
  description   TEXT    NOT NULL DEFAULT '',
  color         TEXT    NOT NULL DEFAULT 'violet',
  frequency     TEXT    NOT NULL CHECK(frequency IN ('daily', 'weekly')),
  targetPerWeek INTEGER NOT NULL DEFAULT 7 CHECK(targetPerWeek BETWEEN 1 AND 7),
  archived      INTEGER NOT NULL DEFAULT 0,
  sortOrder     INTEGER NOT NULL DEFAULT 0,
  createdAt     TEXT    NOT NULL,
  updatedAt     TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_habits_user ON habits(userId, archived, sortOrder);

-- One row per habit per completed day; unchecking deletes the row.
CREATE TABLE IF NOT EXISTS habit_logs (
  habitId   TEXT NOT NULL REFERENCES habits(id) ON DELETE CASCADE,
  userId    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  date      TEXT NOT NULL,
  createdAt TEXT NOT NULL,
  PRIMARY KEY (habitId, date)
);

CREATE INDEX IF NOT EXISTS idx_habit_logs_user_date ON habit_logs(userId, date);

-- ─── Reminder delivery log ───────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS reminder_log (
  userId  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind    TEXT NOT NULL,
  refId   TEXT NOT NULL,
  forDate TEXT NOT NULL,
  sentAt  TEXT NOT NULL,
  PRIMARY KEY (kind, refId, forDate)
);

CREATE INDEX IF NOT EXISTS idx_reminder_log_user ON reminder_log(userId);
CREATE INDEX IF NOT EXISTS idx_reminder_log_sent ON reminder_log(sentAt);

-- ─── Accounts, categories, transfers, phone push ─────────────────────────────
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

-- ─── Lending and borrowing ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS loans (
  id        TEXT PRIMARY KEY,
  userId    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK(direction IN ('lent', 'borrowed')),
  kind      TEXT NOT NULL CHECK(kind IN ('person', 'lender')),
  name      TEXT NOT NULL,
  rateType  TEXT NOT NULL DEFAULT 'none' CHECK(rateType IN ('none', 'monthly', 'yearly')),
  rate      REAL NOT NULL DEFAULT 0 CHECK(rate >= 0),
  dueDate   TEXT,
  note      TEXT NOT NULL DEFAULT '',
  settledOn TEXT,
  createdAt TEXT NOT NULL,
  updatedAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_loans_user ON loans(userId, direction, settledOn);

CREATE TABLE IF NOT EXISTS loan_entries (
  id        TEXT PRIMARY KEY,
  userId    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  loanId    TEXT NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
  date      TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK(kind IN ('principal', 'payment', 'writeoff')),
  principal REAL NOT NULL DEFAULT 0 CHECK(principal >= 0),
  interest  REAL NOT NULL DEFAULT 0 CHECK(interest >= 0),
  accountId TEXT REFERENCES accounts(id),
  note      TEXT NOT NULL DEFAULT '',
  createdAt TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_loan_entries_loan ON loan_entries(loanId, date);
CREATE INDEX IF NOT EXISTS idx_loan_entries_user_date ON loan_entries(userId, date DESC, createdAt DESC, id DESC);

-- ─── Habit reminders ────────────────────────────────────────────────────────

-- Per-habit reminder times. days is a bitmask of weekdays, bit 0 = Monday.
CREATE TABLE IF NOT EXISTS habit_reminders (
  habitId   TEXT    NOT NULL REFERENCES habits(id) ON DELETE CASCADE,
  userId    TEXT    NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  time      TEXT    NOT NULL,
  days      INTEGER NOT NULL CHECK(days BETWEEN 1 AND 127),
  enabled   INTEGER NOT NULL DEFAULT 1,
  createdAt TEXT    NOT NULL,
  PRIMARY KEY (habitId, time)
);

CREATE INDEX IF NOT EXISTS idx_habit_reminders_user ON habit_reminders(userId, enabled);
