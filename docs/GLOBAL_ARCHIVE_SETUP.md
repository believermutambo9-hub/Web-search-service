# Apex 90 — Global Football Match Archive & Ingestion Setup Notes

No single free API covers 100% of all-time football matches worldwide (every confederation, lower tier, cup, youth/reserve league, international tournament, and friendly since 1872). Apex 90 solves this with a **canonical PostgreSQL schema**, **provider-agnostic adapters**, **cross-API deduplication**, and **resumable backfill + adaptive live sync**.

## 1. API Quotas, Coverage & Licensing Matrix

| Provider | Env Variable | Free Tier / Rate Limit | Historical Coverage | Events / Stats / Live | Licensing Notes |
| --- | --- | --- | --- | --- | --- |
| **football-data.org v4** | `FOOTBALL_DATA_API_KEY` | 10 req/min (Apex 90 paces safely at 8 req/min); 12 major comps | ~2018+ (1–3 seasons on free tier) | Scores & fixtures / Live (no shots/events on free) | Non-commercial free tier; paid license for commercial redistribution |
| **API-Football v3** | `API_FOOTBALL_KEY` | Free: 100 req/day; Pro: 7,500/day; Ultra/Mega: 75k–150k/day | Broadest worldwide (~1,100+ leagues, youth/reserve/cups), ~2010+ | Events, shots, corners, fouls, offsides, live | Caching allowed for app operation; no raw resale |
| **Sportmonks v3** | `SPORTMONKS_API_TOKEN` | Free: Danish Superliga & Scottish Prem; Paid: up to 3,000 req/hr/entity | 2005+ worldwide on paid plans (xG, odds, events) | Full events, stats, live | Commercial storage/redistribution per plan terms |
| **StatsBomb Open Data** | None (JSON import) | Unlimited local/batch import | Selected historic tournaments & club seasons | Full event stream, coordinates, xG | Requires attribution per StatsBomb Open Data license |
| **Opta (Stats Perform)** | `OPTA_API_KEY` (optional) | Enterprise commercial contract | Deep multi-decade top-tier archives | Full events, tracking, live | Strict commercial contract required |
| **CSV / JSON / NDJSON Archives** | None (local upload) | Up to 2 MB / 5,000 rows per request | 1872–present internationals & domestic CSVs (`football-data.co.uk`, `openfootball`, Kaggle) | Scores + shots/corners/fouls/cards (dataset dependent) | Respect source license (CC0 / MIT / CC-BY) |
| **Parquet Archives** | External DuckDB ETL | Self-hosted | 100k–10M+ row lakes | Full | Convert to CSV/NDJSON or attach a dedicated DuckDB worker |

## 2. Recommended Hybrid Data Strategy for Maximum Coverage

1. **Pre-2010 History (1872–2009):** Import open CSV/JSON archives (international results from 1872+, domestic league CSVs with shots/corners/fouls from ~2000+) via `POST /api/global-archive/import`.
2. **Modern Lower Tiers, Cups, Youth & Reserve Leagues:** Attach a paid `API_FOOTBALL_KEY` or `SPORTMONKS_API_TOKEN` plan and run resumable checkpointed steps via `POST /api/global-archive/backfill/step`.
3. **Deep Event / xG Analytics:** Batch-upload StatsBomb Open Data JSON (or licensed Opta feeds) with `format: "statsbomb"` / `"opta"`.
4. **Live Updates:** Combine adaptive polling (20s during live matches, 2 min pre-kickoff, 5 min idle) with `POST /api/global-archive/live/webhook` (protected by optional `ARCHIVE_WEBHOOK_SECRET`) and subscribe clients via SSE `GET /api/global-archive/live/stream`.

## 3. PostgreSQL Schema & Partitioning Rollout

- Operational Drizzle ORM tables live in `/src/db/schema.ts` and are pushed via `drizzle-kit push`.
- All timestamps strictly use **UTC `TIMESTAMPTZ`**.
- Deduplication across APIs is enforced through:
  - `entity_alias_overrides` (highest-priority manual operator overrides)
  - `external_id_mappings` (`UNIQUE (entity_type, provider, external_id)`)
  - Canonical fixture signature hashing (`kickoff_utc` date + `home_team_id` + `away_team_id`)
  - `archive_match_events` (`UNIQUE (match_id, provider, provider_event_key)`)
  - `archive_match_stats` (`UNIQUE (match_id, team_id, period, provider)`)
  - `raw_provider_payloads` (`UNIQUE (provider, entity_type, external_key, payload_hash)`)
- For multi-decade scale (**5M+ matches / 100M+ events**), execute `/db/migrations/canonical_global_archive.sql` directly on PostgreSQL 15+ to enable native **yearly `RANGE (kickoff_utc)` partitioning** (`archive_matches_p`, `archive_match_events_p`, `archive_match_stats_p`), trigram fuzzy search indexes (`pg_trgm`), and the `ensure_archive_year_partition(parent_table, target_year)` helper function.

## 4. Environment Variables (No Secrets Committed)

```env
FOOTBALL_DATA_API_KEY=
API_FOOTBALL_KEY=
SPORTMONKS_API_TOKEN=
ARCHIVE_WEBHOOK_SECRET=
ENABLE_AUTO_BACKFILL=false
```

## 5. Failure Isolation Guarantees

- **Circuit Breakers:** Automatically open on HTTP `401`/`403` (suspended/quota exhausted) or 3 consecutive errors, persisting `circuit_state` and `circuit_open_until` inside `ingestion_checkpoints`.
- **Exponential Backoff:** Persisted per checkpoint via `backoff_until` so container restarts never hammer rate-limited APIs.
- **Dead-Letter Quarantine:** Malformed rows or unparseable timestamps are never silently dropped; they are written to `quarantine_payloads` and can be inspected and replayed via `POST /api/global-archive/quarantine/:id/replay`.
