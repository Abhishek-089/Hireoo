-- Baseline: schema already existed on Supabase before Prisma Migrate history was added.
-- Mark as applied (does not re-run DDL on a populated DB):
--   npx prisma migrate resolve --applied 20260407120000_baseline
-- One-off SQL that used to live in prisma/migrations/*.sql is in prisma/manual-sql/.
SELECT 1;
