CREATE TABLE IF NOT EXISTS booking_codes (
  code              VARCHAR(12) PRIMARY KEY,
  legs_json         JSONB NOT NULL,
  slip_type         VARCHAR(16) NOT NULL DEFAULT 'MULTIPLE', -- 'SINGLE' | 'MULTIPLE' | 'SYSTEM'
  combined_odds     NUMERIC(12, 4) NOT NULL,
  stake_amount      NUMERIC(12, 2),
  created_at_utc    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at_utc    TIMESTAMPTZ NOT NULL DEFAULT (NOW() + INTERVAL '48 hours'),
  access_count      INTEGER NOT NULL DEFAULT 0,
  last_loaded_utc   TIMESTAMPTZ,
  CONSTRAINT chk_legs_non_empty CHECK (jsonb_typeof(legs_json) = 'array' AND jsonb_array_length(legs_json) > 0),
  CONSTRAINT chk_odds_positive CHECK (combined_odds >= 1.01)
);

CREATE INDEX IF NOT EXISTS idx_booking_codes_expires ON booking_codes (expires_at_utc);
