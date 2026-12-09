-- Money lent to and borrowed from people or lenders, kept apart from spending and income.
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
