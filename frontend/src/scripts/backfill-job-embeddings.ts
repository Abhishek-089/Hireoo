#!/usr/bin/env tsx
/**
 * Backfill job embeddings (local Xenova/all-MiniLM-L6-v2, 384 dims — no OpenAI).
 *
 * Requires: DATABASE_URL only. First run downloads the model (~25–90MB cache).
 *
 * Usage (from frontend/):
 *   npx tsx src/scripts/backfill-job-embeddings.ts
 *   npx tsx src/scripts/backfill-job-embeddings.ts 80   # batch size (default 50)
 *
 * Stops when no more NULL embeddings. Safe to re-run; skips rows that already have vectors.
 *
 * DB column must be `vector(384)` — run `migrate_job_embedding_to_384.sql` if you had vector(1536).
 */

import { loadEnvConfig } from "@next/env"
import { Prisma } from "@prisma/client"
import type { PrismaClient } from "@prisma/client"

// ESM hoists static imports — env must load before `../lib/prisma` is evaluated.
loadEnvConfig(process.cwd())

type JobRow = {
  id: string
  title: string | null
  company: string | null
  location: string | null
  description: string | null
  requirements: string | null
  skills: string[]
  job_type: string | null
  experience_level: string | null
}

function buildEmbedText(job: JobRow): string {
  const parts: string[] = []
  if (job.title) parts.push(`Title: ${job.title}`)
  if (job.company) parts.push(`Company: ${job.company}`)
  if (job.location) parts.push(`Location: ${job.location}`)
  if (job.job_type) parts.push(`Job type: ${job.job_type}`)
  if (job.experience_level) parts.push(`Experience: ${job.experience_level}`)
  if (job.skills?.length) parts.push(`Skills: ${job.skills.join(", ")}`)
  if (job.requirements) parts.push(`Requirements: ${job.requirements.slice(0, 6000)}`)
  if (job.description) parts.push(`Description: ${job.description.slice(0, 12000)}`)
  return parts.join("\n").trim()
}

async function setJobEmbedding(
  prisma: PrismaClient,
  jobId: string,
  embedding: number[]
): Promise<void> {
  const literal = `[${embedding.join(",")}]`
  await prisma.$executeRawUnsafe(
    `UPDATE "Job" SET embedding = $1::vector(384) WHERE id = $2`,
    literal,
    jobId
  )
}

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error(
      "DATABASE_URL is not set. Add it to .env.local in frontend/ and run from that directory."
    )
    process.exit(1)
  }
  const [{ prisma }, { EmbeddingsService, JOB_EMBEDDING_DIMENSIONS }] = await Promise.all([
    import("../lib/prisma"),
    import("../lib/embeddings"),
  ])

  const batchSize = Math.min(200, Math.max(1, parseInt(process.argv[2] || "50", 10)))
  let total = 0
  let skippedEmpty = 0

  while (true) {
    const rows = await prisma.$queryRaw<JobRow[]>(Prisma.sql`
      SELECT id, title, company, location, description, requirements, skills, job_type, experience_level
      FROM "Job"
      WHERE embedding IS NULL
      ORDER BY scraped_at DESC
      LIMIT ${batchSize}
    `)

    if (rows.length === 0) {
      console.log(`Done. Updated ${total} jobs. Skipped (no text) ${skippedEmpty}.`)
      break
    }

    const prepared: { job: JobRow; text: string }[] = []
    for (const job of rows) {
      const text = buildEmbedText(job)
      if (text.length < 8) {
        skippedEmpty++
        console.warn(`[skip] ${job.id} — no title/description/skills to embed`)
        continue
      }
      prepared.push({ job, text })
    }

    if (prepared.length === 0) {
      console.log("Batch had only empty-text rows; stopping to avoid a loop.")
      break
    }

    const texts = prepared.map((p) => p.text)
    const vectors = await EmbeddingsService.createBatchEmbeddings(texts)

    for (let i = 0; i < prepared.length; i++) {
      const { job } = prepared[i]
      const emb = vectors[i]
      if (!emb || emb.length !== JOB_EMBEDDING_DIMENSIONS) {
        console.error(`[err] ${job.id} — bad embedding length`)
        continue
      }
      await setJobEmbedding(prisma, job.id, emb)
      total++
    }

    console.log(`Progress: ${total} jobs embedded (last batch ${prepared.length})`)
  }

  await prisma.$disconnect()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
