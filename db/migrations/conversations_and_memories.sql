-- Optional: enable semantic search over past memories/messages
CREATE EXTENSION IF NOT EXISTS vector;

-- 1. Conversation threads
CREATE TABLE IF NOT EXISTS conversations (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         TEXT NOT NULL,
  title           TEXT,
  summary         TEXT, -- Rolling summary of older messages
  created_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at_utc  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_conversations_user_updated
  ON conversations (user_id, updated_at_utc DESC);

-- 2. Full message log (exact saved conversation)
CREATE TABLE IF NOT EXISTS messages (
  id                BIGSERIAL PRIMARY KEY,
  conversation_id   UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role              TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  content           TEXT NOT NULL,
  metadata_json     JSONB, -- Optional: booking codes, match IDs, sources, tokens
  created_at_utc    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_messages_convo_created
  ON messages (conversation_id, created_at_utc ASC);

-- 3. Distilled long-term memory (facts, preferences, context)
CREATE TABLE IF NOT EXISTS agent_memories (
  id                BIGSERIAL PRIMARY KEY,
  user_id           TEXT NOT NULL,
  source_convo_id   UUID REFERENCES conversations(id) ON DELETE SET NULL,
  memory_type       TEXT NOT NULL DEFAULT 'episodic', -- 'fact' | 'preference' | 'episodic' | 'rule'
  content           TEXT NOT NULL,
  embedding         vector(1536), -- Optional: match your embedding model's dimension
  created_at_utc    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_memories_user_type
  ON agent_memories (user_id, memory_type);
