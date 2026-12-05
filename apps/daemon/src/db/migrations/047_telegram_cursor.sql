-- Telegram channel (telegram.ts). One row: the last Telegram update_id that was posted to the conversation or deliberately
-- ignored, for the bot that owns it. A different bot (token change) starts a fresh sequence. The row is written in the
-- same transaction as the ledger message it belongs to, so a crash can neither replay nor drop a message.
CREATE TABLE IF NOT EXISTS telegram_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  bot_id TEXT NOT NULL,
  update_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
