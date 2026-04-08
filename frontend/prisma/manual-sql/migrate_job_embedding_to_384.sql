-- ============================================================
-- Migrate Job.embedding from vector(1536) → vector(384)
-- Run ONCE in Supabase SQL Editor (or psql) after deploying
-- local MiniLM embeddings (EmbeddingsService / @xenova/transformers).
--
-- Old OpenAI-sized vectors are incompatible; they must be cleared.
-- Re-run: npm run backfill-job-embeddings
-- ============================================================

DROP INDEX IF EXISTS idx_job_embedding_hnsw;

UPDATE "Job" SET embedding = NULL WHERE embedding IS NOT NULL;

ALTER TABLE "Job" DROP COLUMN IF EXISTS embedding;

ALTER TABLE "Job" ADD COLUMN embedding vector(384);

CREATE INDEX IF NOT EXISTS idx_job_embedding_hnsw
  ON "Job" USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);
