-- ============================================================
-- Search Performance Migration
-- Run this ONCE in Supabase SQL Editor before deploying code.
-- ============================================================

-- 1. Ensure pgvector extension is enabled (Supabase enables it by default)
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Nullify any empty/malformed embedding arrays before type conversion.
UPDATE "Job"
  SET embedding = NULL
  WHERE embedding IS NOT NULL
    AND (array_length(embedding, 1) IS NULL OR array_length(embedding, 1) != 384);

-- 3. Change the embedding column from float8[] to pgvector's native vector type.
--    This is REQUIRED for the HNSW index to work.
--    Dimension 384 = local Xenova/all-MiniLM-L6-v2 (same as EmbeddingsService in app).
ALTER TABLE "Job"
  ALTER COLUMN embedding TYPE vector(384)
  USING embedding::vector(384);

-- 3. Build an HNSW approximate-nearest-neighbour index on the embedding column.
--    This reduces vector search from O(n) full scan to O(log n) — the single
--    biggest win, turning a 10-30s query into ~10ms at 1 lakh rows.
--
--    m=16  : connections per graph layer (16 is the recommended default)
--    ef_construction=64 : build-time quality (higher = better recall, slower build)
CREATE INDEX IF NOT EXISTS idx_job_embedding_hnsw
  ON "Job" USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- 4. Create an immutable wrapper function for to_tsvector.
--    PostgreSQL's GENERATED columns require every function to be IMMUTABLE.
--    The wrapper explicitly declares this so the generated column is accepted.
CREATE OR REPLACE FUNCTION job_search_tsvector(
  p_title text, p_description text, p_requirements text, p_skills text[]
)
RETURNS tsvector
LANGUAGE sql
IMMUTABLE PARALLEL SAFE
AS $$
  SELECT to_tsvector(
    'english'::regconfig,
    coalesce(p_title, '') || ' ' ||
    coalesce(p_description, '') || ' ' ||
    coalesce(p_requirements, '') || ' ' ||
    array_to_string(p_skills, ' ')
  )
$$;

-- Add a generated tsvector column for full-text search.
-- GENERATED ALWAYS AS ... STORED means PostgreSQL keeps it in sync
-- automatically — no application code needed on writes.
ALTER TABLE "Job"
  ADD COLUMN IF NOT EXISTS search_vector tsvector
  GENERATED ALWAYS AS (
    job_search_tsvector(title, description, requirements, skills)
  ) STORED;

-- 5. GIN index on the tsvector column — makes full-text @@ queries instant.
CREATE INDEX IF NOT EXISTS idx_job_search_vector_gin
  ON "Job" USING GIN (search_vector);

-- 6. GIN index on the skills array — makes skills && ARRAY[...] queries instant.
CREATE INDEX IF NOT EXISTS idx_job_skills_gin
  ON "Job" USING GIN (skills);

-- 7. Optional: partial indexes on common filter columns.
--    These speed up location/job_type/experience_level WHERE clauses.
CREATE INDEX IF NOT EXISTS idx_job_location_lower
  ON "Job" (lower(location)) WHERE location IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_job_type_lower
  ON "Job" (lower(job_type)) WHERE job_type IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_job_experience_lower
  ON "Job" (lower(experience_level)) WHERE experience_level IS NOT NULL;
