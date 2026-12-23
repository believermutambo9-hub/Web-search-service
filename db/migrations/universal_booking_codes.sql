CREATE TABLE IF NOT EXISTS universal_booking_codes (
  code              VARCHAR(12) PRIMARY KEY,
  legs_json         JSONB NOT NULL, -- Canonical legs (vendor-agnostic)
  slip_type         VARCHAR(16) NOT NULL DEFAULT 'MULTIPLE',
  baseline_odds     NUMERIC(12, 4) NOT NULL,
  stake_amount      NUMERIC(12, 2),
  created_at_utc    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at_utc    TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '48 hours'),
  access_count      INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT chk_u_legs_non_empty CHECK (jsonb_typeof(legs_json) = 'array' AND jsonb_array_length(legs_json) > 0)
);

CREATE INDEX IF NOT EXISTS idx_universal_booking_codes_expires ON universal_booking_codes (expires_at_utc);

-- Maps a universal code to any bookmaker's native IDs / share code
CREATE TABLE IF NOT EXISTS booking_code_mappings (
  universal_code    VARCHAR(12) NOT NULL REFERENCES universal_booking_codes(code) ON DELETE CASCADE,
  bookmaker_id      VARCHAR(32) NOT NULL, -- e.g. 'sportybet', 'betway', '1xbet', 'apex90'
  native_code       TEXT,                 -- Bookmaker's own booking code if supported
  resolved_legs     JSONB NOT NULL,       -- Bookmaker-specific IDs, live odds & match status
  mapped_odds       NUMERIC(12, 4),
  updated_at_utc    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (universal_code, bookmaker_id)
);
