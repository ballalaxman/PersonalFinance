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
