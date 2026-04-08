-- Migration: Add daily job search quota fields to User table
-- Run this on your Supabase / PostgreSQL database, then run: npx prisma generate

ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "daily_searches_count"    INTEGER   NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "daily_searches_reset_at" TIMESTAMP WITH TIME ZONE;
