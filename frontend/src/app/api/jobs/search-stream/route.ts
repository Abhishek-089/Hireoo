/**
 * GET /api/jobs/search-stream
 *
 * Server-Sent Events endpoint that streams job search results in two phases:
 *
 *   Phase 1 (fast  ~50–150 ms) → Multi-variant parallel keyword search.
 *                                 Results sent immediately as "keyword" batch.
 *   Phase 2 (slower ~300–800 ms) → Semantic (pgvector) search on the primary query.
 *                                   Results sent as "semantic" batch, client merges them.
 *
 * SSE event format:
 *   data: { type: "status",   phase: "keyword"|"semantic", message: string }
 *   data: { type: "results",  batch: 1|2, jobs: Job[], total: number, searchMode: string, expandedTerms: string[] }
 *   data: { type: "done" }
 *   data: { type: "error",    message: string }
 *
 * Rate limiting: only fresh queries (offset=0) consume the daily quota.
 */

import { NextRequest } from "next/server"
import { getServerSession } from "next-auth/next"
import { authOptions } from "@/lib/auth"
import { JobSearchLimitService } from "@/lib/job-search-limit-service"
import {
  parallelKeywordSearch,
  keywordSearch,
  JobResult,
} from "@/lib/semantic-search"
import { expandSearchQuery, generateQueryVariants, parseMultiKeywordQuery } from "@/lib/skill-taxonomy"
import { EmbeddingsService } from "@/lib/embeddings"
import { prisma } from "@/lib/prisma"
import { Prisma } from "@prisma/client"

const encoder = new TextEncoder()

function sseChunk(data: object): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(data)}\n\n`)
}

// ── Semantic (pgvector) search — inlined here to avoid exporting private helpers ──

async function vectorSearchLocal(opts: {
  embedding: number[]
  expandedTerms: string[]
  fetchLimit: number
  location?: string
  jobType?: string
  experienceLevel?: string
}): Promise<JobResult[]> {
  const { embedding, expandedTerms, fetchLimit, location, jobType, experienceLevel } = opts
  const vectorLiteral = `[${embedding.join(",")}]`

  const conditions: Prisma.Sql[] = [
    Prisma.sql`j.status = 'active'`,
    Prisma.sql`j.embedding IS NOT NULL`,
  ]
  if (location) conditions.push(Prisma.sql`j.location ILIKE ${"%" + location + "%"}`)
  if (jobType) conditions.push(Prisma.sql`j.job_type ILIKE ${"%" + jobType + "%"}`)
  if (experienceLevel) conditions.push(Prisma.sql`j.experience_level ILIKE ${"%" + experienceLevel + "%"}`)

  const whereClause = Prisma.join(conditions, " AND ")

  const boostTerms = expandedTerms.slice(0, 6)
  const boostParts = boostTerms.map(
    (term) =>
      Prisma.sql`(CASE WHEN LOWER(j.title) LIKE LOWER(${"%" + term + "%"}) THEN 0.12 ELSE 0 END)
               + (CASE WHEN j.skills && ARRAY[${term}]::text[] THEN 0.08 ELSE 0 END)`
  )
  const keywordBoost = boostParts.length > 0 ? Prisma.join(boostParts, " + ") : Prisma.sql`0`

  const rows = await prisma.$queryRaw<
    Array<{
      id: string
      title: string | null
      company: string | null
      location: string | null
      description: string | null
      skills: string[]
      salary_range: string | null
      job_type: string | null
      experience_level: string | null
      source_url: string | null
      application_url: string | null
      posted_date: Date | null
      scraped_at: Date
      semantic_score: string
    }>
  >(
    Prisma.sql`
      SELECT
        j.id, j.title, j.company, j.location, j.description,
        j.skills, j.salary_range, j.job_type, j.experience_level,
        j.source_url, j.application_url, j.posted_date, j.scraped_at,
        ROUND(
          CAST(
            (1 - (j.embedding <=> ${vectorLiteral}::vector(384))) * 0.8
            + (${keywordBoost}) * 0.2
          AS NUMERIC), 4
        ) AS semantic_score
      FROM "Job" j
      WHERE ${whereClause}
      ORDER BY j.embedding <=> ${vectorLiteral}::vector(384) ASC
      LIMIT ${fetchLimit}
    `
  )

  return rows
    .filter((r) => parseFloat(r.semantic_score) >= 0.15)
    .map((r) => ({
      ...r,
      description: r.description
        ? r.description.length > 500
          ? r.description.substring(0, 500) + "..."
          : r.description
        : null,
      relevance_score: Math.round(parseFloat(r.semantic_score) * 100),
    }))
}

// ─── Route handler ────────────────────────────────────────────────────────────

export async function GET(request: NextRequest) {
  // ── Auth ──────────────────────────────────────────────────────────────────
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return new Response(
      `data: ${JSON.stringify({ type: "error", message: "Unauthorized" })}\n\n`,
      { status: 401, headers: { "Content-Type": "text/event-stream" } }
    )
  }
  const userId = session.user.id as string

  // ── Params ────────────────────────────────────────────────────────────────
  const { searchParams } = new URL(request.url)
  const query = searchParams.get("q")?.trim()
  const limit = Math.min(parseInt(searchParams.get("limit") || "20"), 100)
  const offset = parseInt(searchParams.get("offset") || "0")
  const location = searchParams.get("location")?.trim() || undefined
  const jobType = searchParams.get("job_type")?.trim() || undefined
  const experienceLevel = searchParams.get("experience_level")?.trim() || undefined

  if (!query) {
    return new Response(
      `data: ${JSON.stringify({ type: "error", message: "Query required" })}\n\n`,
      { status: 400, headers: { "Content-Type": "text/event-stream" } }
    )
  }

  // ── Rate limiting (fresh queries only) ───────────────────────────────────
  if (offset === 0) {
    const { allowed, info } = await JobSearchLimitService.checkAndIncrement(userId)
    if (!allowed) {
      return new Response(
        `data: ${JSON.stringify({ type: "error", message: "Daily search limit reached", limitInfo: info })}\n\n`,
        { status: 429, headers: { "Content-Type": "text/event-stream" } }
      )
    }
  }

  // ── Parse multi-keyword input & build variants ───────────────────────────
  // "financial analyst, data analyst" → two segments searched independently
  const segments = parseMultiKeywordQuery(query)
  const isMultiKeyword = segments.length > 1

  const queryVariants = generateQueryVariants(query)
  // Ensure each raw segment is included as its own variant for multi-keyword input
  if (isMultiKeyword) {
    segments.forEach((s) => {
      if (!queryVariants.includes(s)) queryVariants.unshift(s)
    })
  }

  const primaryTerms = expandSearchQuery(segments[0])
  // For semantic search, use the first/primary segment (most specific intent)
  const embeddingQuery = isMultiKeyword ? segments[0] : query
  const baseOpts = { limit: limit + offset + 20, offset: 0, location, jobType, experienceLevel }

  // ── Build the SSE stream ──────────────────────────────────────────────────
  const stream = new ReadableStream({
    async start(controller) {
      const signal = request.signal
      const send = (data: object) => {
        if (signal.aborted) return  // ← stop sending if client disconnected
        try {
          controller.enqueue(sseChunk(data))
        } catch {
          // client disconnected
        }
      }
      try {
        // ── Phase 1: Keyword search ──────────────────────────────────────────

        // Check before starting expensive Phase 1
        if (signal.aborted) {
          controller.close()
          return
        }

        send({ type: "status", phase: "keyword", message: "Searching database..." })

        let kwResult = await parallelKeywordSearch(queryVariants, {
          ...baseOpts,
          skipStatusFilter: false,
        })
        if (kwResult.total === 0) {
          kwResult = await parallelKeywordSearch(queryVariants, {
            ...baseOpts,
            skipStatusFilter: true,
          })
        }

        if (kwResult.total === 0) {
          const words = query
            .toLowerCase()
            .split(/[\s,;|/]+/)
            .filter((w: string) => w.length >= 3)
            .slice(0, 4)
          if (words.length > 0) {
            kwResult = await parallelKeywordSearch(words, {
              ...baseOpts,
              skipStatusFilter: true,
            })
          }
        }
        const kwPage = kwResult.jobs.slice(offset, offset + limit)
        const limitInfo = await JobSearchLimitService.getLimitInfo(userId)

        send({
          type: "results",
          batch: 1,
          jobs: kwPage,
          total: kwResult.total,
          limit,
          offset,
          query,
          expandedTerms: primaryTerms,
          searchMode: "keyword",
          variants: queryVariants,
          limitInfo,
        })
        // ── Phase 2: Semantic search ─────────────────────────────────────────

        // Check before starting expensive Phase 2
        if (signal.aborted) {
          console.log(`[SearchStream] Client disconnected — aborting semantic phase for userId=${userId}`)
          controller.close()
          return
        }

        send({ type: "status", phase: "semantic", message: "Running AI similarity search..." })

        let embedding: number[] | null = null
        try {
          embedding = await EmbeddingsService.createJobEmbedding(embeddingQuery)
        } catch {
          // embedding unavailable — keyword results are sufficient
        }
        // Check after embedding (it can take 300-800ms)
        if (signal.aborted) {
          console.log(`[SearchStream] Client disconnected after embedding — skipping vector search for userId=${userId}`)
          controller.close()
          return
        }

        if (embedding && embedding.length > 0) {
          try {
            const semanticJobs = await vectorSearchLocal({
              embedding,
              expandedTerms: primaryTerms,
              fetchLimit: (offset + limit) * 3,
              location,
              jobType,
              experienceLevel,
            })
            if (semanticJobs.length > 0) {
              const kwIds = new Set(kwPage.map((j) => j.id))
              const newSemanticJobs = semanticJobs.filter((j) => !kwIds.has(j.id))
              const allIds = new Set(semanticJobs.map((j) => j.id))

              const kwSupplement = kwResult.jobs
                .filter((j) => !allIds.has(j.id))
                .slice(0, Math.max(0, limit - semanticJobs.length))

              const mergedJobs = [...semanticJobs, ...kwSupplement]
              const mergedPage = mergedJobs.slice(offset, offset + limit)
              const estimatedTotal = Math.max(semanticJobs.length, kwResult.total)
              send({
                type: "results",
                batch: 2,
                jobs: mergedPage,
                newJobs: newSemanticJobs.slice(0, limit),
                total: estimatedTotal,
                limit,
                offset,
                query,
                expandedTerms: primaryTerms,
                searchMode: kwSupplement.length > 0 ? "hybrid" : "semantic",
                limitInfo,
              })
            }
          } catch (err) {
            console.warn("[SearchStream] Semantic phase failed:", err)
          }
        }
        send({ type: "done" })
      } catch (err) {
        console.error("[SearchStream] Error:", err)
        send({ type: "error", message: "Search failed" })
        send({ type: "done" })
      } finally {
        controller.close()
      }
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  })
}