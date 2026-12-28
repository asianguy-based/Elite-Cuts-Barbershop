-- Gift cards (bought by one person, used by another) and the walk-in counter (no booking needed).
-- Apply once to an existing database:  npx wrangler d1 migrations apply elite-cuts --remote
-- New shop: run schema.sql first, then the migrations in order.
-- Everything here only adds tables, columns and indexes: existing bookings, wallets and stamps are untouched,
-- and the previous Worker keeps working on the migrated database.

-- One row per gift card. The code is worth money, so only its SHA-256 hash is stored (plus the last 4 characters
-- so staff can recognise it). code_hash stays NULL until Stripe confirms the payment. Gift cards never expire
-- and never lose value to fees: there is no expiry column on purpose ('expired' = the checkout was never paid).
CREATE TABLE IF NOT EXISTS gift_cards (
  id                 TEXT PRIMARY KEY,
  token_hash         TEXT UNIQUE,              -- the buyer's private link; NULL once staff replace the code
  code_hash          TEXT UNIQUE,
  code_last4         TEXT NOT NULL DEFAULT '',
  amount_cents       INTEGER NOT NULL CHECK (amount_cents > 0),
  status             TEXT NOT NULL CHECK (status IN ('pending', 'active', 'claimed', 'void', 'expired')),
  test_mode          INTEGER NOT NULL DEFAULT 1 CHECK (test_mode IN (0, 1)),   -- bought with a Stripe test key
  buyer_name         TEXT NOT NULL DEFAULT '',
  buyer_email        TEXT NOT NULL DEFAULT '',
  recipient_name     TEXT NOT NULL DEFAULT '',
  message            TEXT NOT NULL DEFAULT '',
  stripe_session_id  TEXT,
  claimed_phone      TEXT,                     -- the wallet the card was moved to
  claimed_at         TEXT,
  paid_at            TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS gift_cards_by_created ON gift_cards (created_at);

-- Every counter sale staff record: a walk-in paid from the wallet, from a gift card, or at the till, and/or a stamp.
-- request_id is made by the screen once per sale, so a double tap or a retry records one sale, not two.
CREATE TABLE IF NOT EXISTS walkins (
  id             TEXT PRIMARY KEY,
  request_id     TEXT NOT NULL UNIQUE,
  phone          TEXT REFERENCES customers(phone),   -- NULL for a gift card spent with no phone given
  client_name    TEXT NOT NULL DEFAULT '',
  items          TEXT NOT NULL DEFAULT '',
  total_cents    INTEGER NOT NULL CHECK (total_cents >= 0),
  credit_cents   INTEGER NOT NULL DEFAULT 0 CHECK (credit_cents >= 0 AND credit_cents <= total_cents),
  credit_source  TEXT NOT NULL CHECK (credit_source IN ('none', 'wallet', 'gift')),
  gift_id        TEXT REFERENCES gift_cards(id),
  stamped        INTEGER NOT NULL DEFAULT 0 CHECK (stamped IN (0, 1)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  undone_at      TEXT
);
CREATE INDEX IF NOT EXISTS walkins_by_created ON walkins (created_at);

-- Append-only, in cents; a card's balance is the sum. As with the wallet, the worker writes NULL when the balance
-- doesn't cover a spend or claim, and this NOT NULL refuses it and rolls the whole transaction back.
CREATE TABLE IF NOT EXISTS gift_ledger (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  gift_id       TEXT NOT NULL REFERENCES gift_cards(id),
  kind          TEXT NOT NULL CHECK (kind IN ('issue', 'spend', 'claim', 'refund', 'void')),
  amount_cents  INTEGER NOT NULL,
  walkin_id     TEXT REFERENCES walkins(id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
-- Stripe retries webhooks and people tap twice: a card is paid in once, moved to a wallet once, voided once.
CREATE UNIQUE INDEX IF NOT EXISTS gift_once ON gift_ledger (gift_id, kind) WHERE kind IN ('issue', 'claim', 'void');
CREATE UNIQUE INDEX IF NOT EXISTS gift_once_per_walkin ON gift_ledger (walkin_id, kind) WHERE walkin_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS gift_ledger_by_gift ON gift_ledger (gift_id);

-- The wallet and loyalty ledgers keep their kinds (a CHECK can't be changed without rebuilding the table):
--   a claimed gift card   = wallet 'topup' with gift_id        a walk-in charge = wallet 'spend' with walkin_id
--   an undone charge      = wallet 'refund' with walkin_id     a walk-in stamp  = loyalty 'booking' with walkin_id
--   an undone stamp       = loyalty 'adjustment' with walkin_id (negative points, takes the stamp back off)
ALTER TABLE wallet_ledger ADD COLUMN gift_id TEXT REFERENCES gift_cards(id);
ALTER TABLE wallet_ledger ADD COLUMN walkin_id TEXT REFERENCES walkins(id);
CREATE UNIQUE INDEX IF NOT EXISTS wallet_gift_once ON wallet_ledger (gift_id) WHERE gift_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS wallet_once_per_walkin ON wallet_ledger (walkin_id, kind) WHERE walkin_id IS NOT NULL;

ALTER TABLE loyalty_events ADD COLUMN walkin_id TEXT REFERENCES walkins(id);
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_once_per_walkin ON loyalty_events (walkin_id, kind) WHERE walkin_id IS NOT NULL;
