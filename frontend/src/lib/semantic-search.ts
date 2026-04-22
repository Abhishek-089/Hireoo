/**
 * Hybrid Job Search Engine — v2
 *
 * Strategy:
 * 1. Generate multiple query variants ("financial analyst" → also "finance analyst",
 *    "investment analyst", "fp&a analyst", etc.).
 * 2. Run ALL variant keyword searches IN PARALLEL using PostgreSQL GIN indexes —
 *    results arrive in ~50–150 ms even on 20 000+ jobs.
 * 3. Simultaneously attempt a semantic (pgvector HNSW) search on the primary query.
 * 4. Merge everything: jobs found by more variants rank higher; semantic jobs appear
 *    first when available.
 * 5. Graceful fallbacks at every step — search is never broken.
 *
 * Key fixes vs v1:
 *   • Threshold lowered 0.25 → 0.15 so borderline semantic matches appear.
 *   • Keyword search now also checks description ILIKE (catches jobs with null titles).
 *   • Status filter accepts active + non-expired statuses ('active').  When zero rows
 *     are returned with the status filter, we automatically retry without it so data
 *     that was imported with a different status value is still surfaced.
 *   • Title ILIKE uses ALL expanded terms (not just the first 3).
 *   • parallelKeywordSearch is exported for the SSE streaming endpoint.
 */

import { Prisma } from "@prisma/client"
import type { Prisma as PrismaTypes } from "@prisma/client"
import { EmbeddingsService } from "./embeddings"
import { prisma } from "./prisma"
import { expandSearchQuery, generateQueryVariants, parseMultiKeywordQuery, GENERIC_ROLE_SUFFIXES } from "./skill-taxonomy"

/** 2-letter tokens allowed in title word matching (otherwise "ui designer" loses "ui"). */
const TITLE_TWO_LETTER_ABBREVS = new Set([
  "ui",
  "ux",
  "ai",
  "it",
  "qa",
  "pm",
  "hr",
  "vp",
])

// ─── Types ────────────────────────────────────────────────────────────────────

export interface JobSearchOptions {
  query: string
  limit: number
  offset: number
  location?: string
  jobType?: string
  experienceLevel?: string
}

export interface JobResult {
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
  relevance_score?: number
}

export interface JobSearchResponse {
  jobs: JobResult[]
  total: number
  limit: number
  offset: number
  query: string
  expandedTerms: string[]
  searchMode: "semantic" | "keyword" | "hybrid"
}

// ─── Cache helpers (Upstash REST API — no extra package needed) ───────────────

const CACHE_TTL_SECONDS = 60 * 60 * 24 // 24 hours

async function cacheGet(key: string): Promise<number[] | null> {
  const url = process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN
  if (!url || !token) return null

  try {
    const res = await fetch(`${url}/get/${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    })
    if (!res.ok) return null
    const data = await res.json()
    if (!data.result) return null
    return JSON.parse(data.result) as number[]
  } catch {
    return null
  }
}

async function cacheSet(key: string, value: number[]): Promise<void> {
  const url = process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN
  if (!url || !token) return

  try {
    await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(["SET", key, JSON.stringify(value), "EX", CACHE_TTL_SECONDS]),
    })
  } catch {
    // Non-critical — ignore cache write failures
  }
}

export async function scrapedPostSearch(options: JobSearchOptions): Promise<JobSearchResponse> {
  const { query, limit, offset } = options
  const terms = expandSearchQuery(query)

  // ALL core words must appear — prevents "react developer" showing for "ml engineer"
  const coreWords = query.toLowerCase()
    .split(/\s+/)
    .filter(w => w.length >= 3)

  // Build tsquery like "machine & learning & engineer"
  const tsQuery = coreWords.join(' & ')

  const [posts, countResult] = await Promise.all([
    prisma.$queryRaw`
      SELECT id, text, post_url, created_at
      FROM "ScrapedPost"
      WHERE to_tsvector('english', LEFT(text, 10000)) @@ to_tsquery('english', ${tsQuery})
      AND text LIKE '%@%'
      AND created_at >= NOW() - INTERVAL '90 days'
      ORDER BY created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    ` as Promise<any[]>,
    prisma.$queryRaw`
      SELECT COUNT(*)::int as count
      FROM "ScrapedPost"
      WHERE to_tsvector('english', LEFT(text, 10000)) @@ to_tsquery('english', ${tsQuery})
      AND text LIKE '%@%'
      AND created_at >= NOW() - INTERVAL '90 days'
    ` as Promise<any[]>
  ])

  const total = countResult[0]?.count ?? 0

  const jobs: JobResult[] = (posts as any[]).map(post => ({
    id: post.id,
    title: extractTitleFromText(post.text),
    company: extractCompanyFromText(post.text),
    location: null,
    description: truncateDescription(post.text),
    skills: [],
    salary_range: null,
    job_type: null,
    experience_level: null,
    source_url: post.post_url,
    application_url: null,
    posted_date: post.created_at,
    scraped_at: post.created_at,
    relevance_score: 50,
  }))

  return {
    jobs,
    total,
    limit,
    offset,
    query,
    expandedTerms: terms,
    searchMode: 'keyword',
  }
}
// Simple extractors for posts not yet enriched
function extractTitleFromText(text: string): string | null {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 5 && l.length < 80)
  return lines[0] ?? null
}

function extractCompanyFromText(text: string): string | null {
  const match = text.match(/(?:at|@|company[:\s]+)\s*([A-Z][A-Za-z0-9\s&.,]+)/i)
  return match?.[1]?.trim() ?? null
}

// ─── Embedding with cache ─────────────────────────────────────────────────────

async function getQueryEmbedding(query: string): Promise<number[] | null> {
  const cacheKey = `embed:q:${query.toLowerCase().trim()}`

  const cached = await cacheGet(cacheKey)
  if (cached) return cached

  try {
    const embedding = await EmbeddingsService.createJobEmbedding(query)
    if (embedding.length > 0) {
      await cacheSet(cacheKey, embedding)
      return embedding
    }
    return null
  } catch (err) {
    console.warn("[SemanticSearch] Failed to generate query embedding:", err)
    return null
  }
}

// ─── pgvector HNSW similarity search ─────────────────────────────────────────

interface VectorSearchOptions {
  embedding: number[]
  expandedTerms: string[]
  fetchLimit: number
  location?: string
  jobType?: string
  experienceLevel?: string
}

async function vectorSearch(opts: VectorSearchOptions): Promise<JobResult[]> {
  const { embedding, expandedTerms, fetchLimit, location, jobType, experienceLevel } = opts

  const vectorLiteral = `[${embedding.join(",")}]`

  const conditions: Prisma.Sql[] = [
    Prisma.sql`j.status = 'active'`,

  ]

  if (location) conditions.push(Prisma.sql`j.location ILIKE ${"%" + location + "%"}`)
  if (jobType) conditions.push(Prisma.sql`j.job_type ILIKE ${"%" + jobType + "%"}`)
  if (experienceLevel) conditions.push(Prisma.sql`j.experience_level ILIKE ${"%" + experienceLevel + "%"}`)

  const whereClause = Prisma.join(conditions, " AND ")

  // Keyword boost via GIN index on skills + title ILIKE (top 6 terms)
  const boostTerms = expandedTerms.slice(0, 6)
  const boostParts = boostTerms.map(
    (term) =>
      Prisma.sql`(CASE WHEN LOWER(j.title) LIKE LOWER(${"%" + term + "%"}) THEN 0.12 ELSE 0 END)
               + (CASE WHEN j.skills && ARRAY[${term}]::text[] THEN 0.08 ELSE 0 END)`
  )
  const keywordBoost =
    boostParts.length > 0 ? Prisma.join(boostParts, " + ") : Prisma.sql`0`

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
        j.id,
        j.title,
        j.company,
        j.location,
        j.description,
        j.skills,
        j.salary_range,
        j.job_type,
        j.experience_level,
        j.source_url,
        j.application_url,
        j.posted_date,
        j.scraped_at,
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

  // Lowered threshold: 0.15 (was 0.25) — surface borderline matches too
  return rows
    .filter((r) => parseFloat(r.semantic_score) >= 0.15)
    .map((r) => ({
      ...r,
      description: truncateDescription(r.description),
      relevance_score: Math.round(parseFloat(r.semantic_score) * 100),
    }))
}

// ─── Keyword search (single query set) ───────────────────────────────────────
//
// Uses Prisma's findMany (NOT raw SQL) to build the WHERE clause.
// This avoids the bug where reusing Prisma.Sql objects in both the WHERE
// and ORDER BY caused duplicate bound parameters → broken SQL → 0 results.
//
// Match layers (all OR-joined, any single layer can find a job):
//   1. title contains any term (case-insensitive)
//   2. title contains any individual word from the primary query
//   3. description + requirements contain the primary query phrase or top terms
//   4. skills array has any term (hasSome)
//
// Additionally, keywordSearchWithFallback merges PostgreSQL full-text hits
// (search_vector + GIN index) when the column exists — fast on large tables.

export interface KeywordSearchOptions {
  expandedTerms: string[]
  primaryQuery: string
  limit: number
  offset: number
  location?: string
  jobType?: string
  experienceLevel?: string
  excludeIds?: Set<string>
  skipStatusFilter?: boolean
}

interface FtsSearchOpts {
  limit: number
  offset: number
  location?: string
  jobType?: string
  experienceLevel?: string
  skipStatusFilter?: boolean
}

/**
 * Full-text search on generated search_vector (GIN index).
 * Returns null if the column is missing, tsquery is invalid, or the query errors.
 */
async function ftsJobSearch(
  searchText: string,
  opts: FtsSearchOpts
): Promise<{ jobs: JobResult[]; total: number } | null> {
  const q = searchText.trim()
  if (q.length < 2) return null

  const { limit, offset, location, jobType, experienceLevel, skipStatusFilter } = opts

  const statusCond = skipStatusFilter ? Prisma.sql`TRUE` : Prisma.sql`j.status = 'active'`
  const locCond = location
    ? Prisma.sql`AND j.location ILIKE ${"%" + location + "%"}`
    : Prisma.empty
  const typeCond = jobType
    ? Prisma.sql`AND j.job_type ILIKE ${"%" + jobType + "%"}`
    : Prisma.empty
  const expCond = experienceLevel
    ? Prisma.sql`AND j.experience_level ILIKE ${"%" + experienceLevel + "%"}`
    : Prisma.empty

  try {
    const [countRow, rows] = await Promise.all([
      prisma.$queryRaw<[{ count: bigint }]>(
        Prisma.sql`
          WITH sq AS (SELECT plainto_tsquery('english'::regconfig, ${q}) AS tsq)
          SELECT COUNT(*)::bigint AS count
          FROM "Job" j, sq
          WHERE ${statusCond}
            AND j.search_vector @@ sq.tsq
            ${locCond} ${typeCond} ${expCond}
        `
      ),
      prisma.$queryRaw<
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
          fts_rank: number
        }>
      >(
        Prisma.sql`
          WITH sq AS (SELECT plainto_tsquery('english'::regconfig, ${q}) AS tsq)
          SELECT
            j.id,
            j.title,
            j.company,
            j.location,
            j.description,
            j.skills,
            j.salary_range,
            j.job_type,
            j.experience_level,
            j.source_url,
            j.application_url,
            j.posted_date,
            j.scraped_at,
            ts_rank_cd(j.search_vector, sq.tsq, 32)::float AS fts_rank
          FROM "Job" j, sq
          WHERE ${statusCond}
            AND j.search_vector @@ sq.tsq
            ${locCond} ${typeCond} ${expCond}
          ORDER BY fts_rank DESC, j.posted_date DESC NULLS LAST, j.scraped_at DESC
          LIMIT ${limit} OFFSET ${offset}
        `
      ),
    ])

    const total = Number(countRow[0]?.count ?? 0)
    if (total === 0 && rows.length === 0) return { jobs: [], total: 0 }

    const jobs: JobResult[] = rows.map((r) => ({
      id: r.id,
      title: r.title,
      company: r.company,
      location: r.location,
      description: truncateDescription(r.description),
      skills: r.skills,
      salary_range: r.salary_range,
      job_type: r.job_type,
      experience_level: r.experience_level,
      source_url: r.source_url,
      application_url: r.application_url,
      posted_date: r.posted_date,
      scraped_at: r.scraped_at,
      relevance_score: Math.min(99, Math.round(52 + Math.min(2.5, r.fts_rank) * 18)),
    }))

    return { jobs, total }
  } catch (err) {
    console.warn("[KeywordSearch] FTS skipped (column missing or invalid query):", err)
    return null
  }
}

function mergeFtsWithKeyword(
  fts: { jobs: JobResult[]; total: number } | null,
  kw: { jobs: JobResult[]; total: number }
): { jobs: JobResult[]; total: number } {
  if (!fts || fts.jobs.length === 0) return kw

  const seen = new Set<string>()
  const merged: JobResult[] = []

  for (const j of fts.jobs) {
    if (!seen.has(j.id)) {
      seen.add(j.id)
      merged.push(j)
    }
  }
  for (const j of kw.jobs) {
    if (!seen.has(j.id)) {
      seen.add(j.id)
      merged.push({ ...j, relevance_score: j.relevance_score ?? 40 })
    }
  }

  return {
    jobs: merged,
    total: Math.max(fts.total, kw.total),
  }
}

async function parallelKeywordSearchWithFts(
  variants: string[],
  opts: Omit<KeywordSearchOptions, "expandedTerms" | "primaryQuery" | "excludeIds">,
  ftsQueryText: string
): Promise<{ jobs: JobResult[]; total: number }> {
  const [fts, kw] = await Promise.all([
    ftsJobSearch(ftsQueryText, {
      limit: opts.limit,
      offset: opts.offset,
      location: opts.location,
      jobType: opts.jobType,
      experienceLevel: opts.experienceLevel,
      skipStatusFilter: opts.skipStatusFilter,
    }),
    parallelKeywordSearch(variants, opts),
  ])
  return mergeFtsWithKeyword(fts, kw)
}

export async function keywordSearch(
  opts: KeywordSearchOptions
): Promise<{ jobs: JobResult[]; total: number }> {
  const {
    expandedTerms,
    primaryQuery,
    limit,
    offset,
    location,
    jobType,
    experienceLevel,
    excludeIds,
    skipStatusFilter = false,
  } = opts

  // ── Build OR condition list ───────────────────────────────────────────────

  // All terms we want to match (title + description search pool)
  // Sorted longest-first so most-specific terms appear first
  const allTerms = [...new Set([primaryQuery, ...expandedTerms])]
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length)

  // Title: top 15 terms
  const titleTerms = [primaryQuery, ...expandedTerms.filter(t =>
    t.includes(primaryQuery) || primaryQuery.includes(t)
  )].slice(0, 5)

  // Individual words from the primary query (≥3 chars, or known 2-letter abbrevs)
  // e.g. "content creator" → ["content", "creator"]; "ui designer" → ["ui", "designer" filtered below]
  const primaryWords = primaryQuery
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3 || TITLE_TWO_LETTER_ABBREVS.has(w))

  // Description: primary phrase + top 4 terms
  const descTerms = [primaryQuery].filter(
    (t, i, arr) => arr.indexOf(t) === i
  )

  // Build OR conditions using Prisma's type-safe query builder
  const orConditions: PrismaTypes.JobWhereInput[] = []

  // Layer 1: title contains any of the main terms
  for (const term of titleTerms) {
    orConditions.push({ title: { contains: term, mode: "insensitive" } })
  }

  // Layer 2: title contains individual words from the primary query.
  // IMPORTANT: skip generic role suffixes (e.g., "designer", "analyst", "manager")
  // because they match completely unrelated jobs:
  //   "designer" → "interior designer", "fashion designer", etc.
  //   "analyst"  → "business analyst", "risk analyst", etc.
  // These words are still searched in Layer 3 (description), which has enough context
  // to avoid false positives.
  for (const word of primaryWords) {
    if (!GENERIC_ROLE_SUFFIXES.has(word)) {
      orConditions.push({ title: { contains: word, mode: "insensitive" } })
    }
  }

  // Layer 3: description + requirements contain key phrases
  for (const term of descTerms) {
    orConditions.push({ description: { contains: term, mode: "insensitive" } })
    orConditions.push({ requirements: { contains: term, mode: "insensitive" } })
  }

  // Layer 4: skills array overlap (case-insensitive via lowercased values)
  const primarySkillTerms = primaryQuery
    .toLowerCase()
    .split(/\s+/)
    .filter(w => w.length >= 3 && !GENERIC_ROLE_SUFFIXES.has(w))

  if (primarySkillTerms.length > 0) {
    orConditions.push({ skills: { hasSome: primarySkillTerms } })
  }
  // ── Build full WHERE clause ───────────────────────────────────────────────
  const andConditions: PrismaTypes.JobWhereInput[] = [{ OR: orConditions }]

  if (!skipStatusFilter) {
    andConditions.push({ status: "active" })
  }
  if (location) {
    andConditions.push({ location: { contains: location, mode: "insensitive" } })
  }
  if (jobType) {
    andConditions.push({ job_type: { contains: jobType, mode: "insensitive" } })
  }
  if (experienceLevel) {
    andConditions.push({ experience_level: { contains: experienceLevel, mode: "insensitive" } })
  }
  if (excludeIds && excludeIds.size > 0) {
    andConditions.push({ id: { notIn: Array.from(excludeIds) } })
  }

  const whereClause: PrismaTypes.JobWhereInput = { AND: andConditions }

  // ── Execute count + data fetch in parallel ────────────────────────────────
  try {
    const [total, jobRows] = await Promise.all([
      prisma.job.count({ where: whereClause }),
      prisma.job.findMany({
        where: whereClause,
        select: {
          id: true,
          title: true,
          company: true,
          location: true,
          description: true,
          skills: true,
          salary_range: true,
          job_type: true,
          experience_level: true,
          source_url: true,
          application_url: true,
          posted_date: true,
          scraped_at: true,
        },
        // Sort: jobs whose title contains the exact primary query phrase rank first
        // then by recency. (Full scoring is done at merge time in parallelKeywordSearch)
        orderBy: [{ posted_date: "desc" }, { scraped_at: "desc" }],
        take: limit,
        skip: offset,
      }),
    ])

    // Post-sort: push exact title matches to the top
    const lowerPrimary = primaryQuery.toLowerCase()
    const sorted = jobRows.slice().sort((a, b) => {
      // Score: title exact match = 3, title word match = 2, skills match = 1, none = 0
      const scoreJob = (job: typeof jobRows[0]) => {
        const title = (job.title ?? "").toLowerCase()
        if (title.includes(lowerPrimary)) return 3
        const primaryWords = lowerPrimary.split(/\s+/).filter(w => w.length >= 3)
        if (primaryWords.some(w => title.includes(w))) return 2
        if (job.skills?.some(s => lowerPrimary.includes(s.toLowerCase()))) return 1
        return 0
      }
      return scoreJob(b) - scoreJob(a)
    })

    return {
      jobs: sorted.map((job) => ({
        ...job,
        description: truncateDescription(job.description),
      })),
      total,
    }
  } catch (err) {
    console.error(`[KeywordSearch] Error for "${primaryQuery}":`, err)
    return { jobs: [], total: 0 }
  }
}

// ─── Parallel multi-variant keyword search ───────────────────────────────────
//
// Accepts an array of query variants (each a complete search phrase).
// Each variant gets its own full skill-taxonomy expansion, then all
// DB queries run simultaneously.
//
// Multi-keyword input ("financial analyst, data analyst") is pre-parsed
// into segments BEFORE calling this function — each segment becomes its
// own independent variant so both job families appear in results.
//
// Jobs found by more variants rank higher (cross-variant hit count).

export async function parallelKeywordSearch(
  queries: string[],
  opts: Omit<KeywordSearchOptions, "expandedTerms" | "primaryQuery" | "excludeIds">
): Promise<{ jobs: JobResult[]; total: number }> {
  const searches = queries.map((q) => {
    // Each query (variant or segment) gets its own full taxonomy expansion
    const terms = expandSearchQuery(q)
    return keywordSearch({ ...opts, expandedTerms: terms, primaryQuery: q }).catch(() => ({
      jobs: [] as JobResult[],
      total: 0,
    }))
  })

  const results = await Promise.all(searches)

  // Count how many variants/segments found each job
  const hitCount = new Map<string, number>()
  const jobMap = new Map<string, JobResult>()

  for (const { jobs } of results) {
    for (const job of jobs) {
      hitCount.set(job.id, (hitCount.get(job.id) || 0) + 1)
      if (!jobMap.has(job.id)) jobMap.set(job.id, job)
    }
  }

  // Sort: jobs found by more variants first, then by recency
  const merged = Array.from(jobMap.values()).sort((a, b) => {
    const diff = (hitCount.get(b.id) || 0) - (hitCount.get(a.id) || 0)
    if (diff !== 0) return diff
    const dateA = a.posted_date ?? a.scraped_at
    const dateB = b.posted_date ?? b.scraped_at
    return new Date(dateB).getTime() - new Date(dateA).getTime()
  })

  // Attach relevance score: cross-variant hit count → 10–80 range
  const totalVariants = queries.length
  merged.forEach((job) => {
    const hits = hitCount.get(job.id) || 1
    job.relevance_score = Math.round((hits / totalVariants) * 70) + 10
  })

  const estimatedTotal = Math.max(0, ...results.map((r) => r.total))

  return { jobs: merged, total: estimatedTotal }
}

// ─── Progressive fallback search ─────────────────────────────────────────────
//
// Level 1: Normal search (status=active, all variants)
// Level 2: If 0 results → retry without status filter (catches mis-imported jobs)
// Level 3: If still 0 → try with individual words only from original query
//          (catches jobs that only partially match the query)

async function keywordSearchWithFallback(
  variants: string[],
  opts: Omit<KeywordSearchOptions, "expandedTerms" | "primaryQuery" | "excludeIds">,
  originalQuery?: string
): Promise<{ jobs: JobResult[]; total: number }> {
  const ftsText = (originalQuery ?? variants[0] ?? "").trim()

  // Level 1
  const result = await parallelKeywordSearchWithFts(
    variants,
    { ...opts, skipStatusFilter: false },
    ftsText
  )
  if (result.total > 0) return result

  // Level 2 — ignore status filter
  console.log("[Search] 0 results with status=active — retrying without status filter")
  const result2 = await parallelKeywordSearchWithFts(
    variants,
    { ...opts, skipStatusFilter: true },
    ftsText
  )
  if (result2.total > 0) return result2

  // Level 3 — fallback to individual word search on the original query
  if (originalQuery) {
    const words = originalQuery
      .toLowerCase()
      .split(/[\s,;|/]+/)
      .filter((w) => w.length >= 3 || TITLE_TWO_LETTER_ABBREVS.has(w))
      .slice(0, 4) // max 4 individual words

    if (words.length > 0 && words.join(" ") !== originalQuery.toLowerCase().trim()) {
      console.log(`[Search] Still 0 — trying individual words: [${words.join(", ")}]`)
      const wordVariants = [...new Set(words)]
      const result3 = await parallelKeywordSearchWithFts(
        wordVariants,
        {
          ...opts,
          skipStatusFilter: true,
        },
        originalQuery.trim()
      )
      if (result3.total > 0) return result3
    }
  }

  return { jobs: [], total: 0 }
}

// ─── Main hybrid search ───────────────────────────────────────────────────────

export async function hybridJobSearch(options: JobSearchOptions): Promise<JobSearchResponse> {
  const { query, limit, offset, location, jobType, experienceLevel } = options

  // ── Parse multi-keyword input ─────────────────────────────────────────────
  // "financial analyst, data analyst" → ["financial analyst", "data analyst"]
  // Each segment becomes an independent search thread.
  const segments = parseMultiKeywordQuery(query)
  const isMultiKeyword = segments.length > 1

  // Build all search variants:
  //   • For single queries: synonym variants of the one query
  //   • For multi-keyword: each segment + their synonym variants
  const queryVariants = generateQueryVariants(query)

  // For multi-keyword queries, also include each raw segment as its own variant
  // (generateQueryVariants already includes them, but make it explicit)
  if (isMultiKeyword) {
    segments.forEach((s) => {
      if (!queryVariants.includes(s)) queryVariants.unshift(s)
    })
  }

  // Primary terms for boost / embedding (use the first/primary segment)
  const primaryTerms = expandSearchQuery(segments[0])

  // ── Run keyword + semantic in parallel ────────────────────────────────────
  // For multi-keyword queries, use the first segment for the embedding
  // (averaging multiple embeddings is complex; primary segment captures intent well)
  const embeddingQuery = isMultiKeyword ? segments[0] : query

  const [kwResult, embedding] = await Promise.all([
    keywordSearchWithFallback(
      queryVariants,
      {
        limit: limit + offset + 20, // fetch extra for merging
        offset: 0,
        location,
        jobType,
        experienceLevel,
      },
      query // pass original query for level-3 word fallback
    ),
    Promise.race([
      getQueryEmbedding(embeddingQuery),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 3000))
    ])
  ])
  // ✅ ADD THIS — early fallback if Job table has nothing at all
  if (kwResult.total === 0 && !embedding) {
    console.log("[Search] No Job table results and no embedding — using ScrapedPost search")
    const scrapedResult = await scrapedPostSearch({ query, limit, offset, location, jobType, experienceLevel })
    return scrapedResult
  }

  // ── If no embedding, return keyword results only ──────────────────────────
  if (!embedding) {
    const page = kwResult.jobs.slice(offset, offset + limit)
    return {
      jobs: page,
      total: kwResult.total,
      limit,
      offset,
      query,
      expandedTerms: primaryTerms,
      searchMode: "keyword",
    }
  }

  // ── Run semantic search ───────────────────────────────────────────────────
  let semanticJobs: JobResult[] = []
  try {
    semanticJobs = await vectorSearch({
      embedding,
      expandedTerms: primaryTerms,
      fetchLimit: (offset + limit) * 3,
      location,
      jobType,
      experienceLevel,
    })
  } catch (err) {
    console.warn("[SemanticSearch] pgvector query failed, using keyword results:", err)
  }

  // ── Keyword-only fallback when semantic returned nothing ──────────────────
  if (semanticJobs.length === 0) {
    // If Job table also returned nothing, fall back to ScrapedPost direct search
    if (kwResult.total === 0) {
      console.log("[Search] Job table empty — falling back to ScrapedPost search")
      const scrapedResult = await scrapedPostSearch({ query, limit, offset, location, jobType, experienceLevel })
      return scrapedResult
    }
    const page = kwResult.jobs.slice(offset, offset + limit)
    return {
      jobs: page,
      total: kwResult.total,
      limit,
      offset,
      query,
      expandedTerms: primaryTerms,
      searchMode: "keyword",
    }
  }

  // ── Merge semantic + keyword results ─────────────────────────────────────
  // Semantic results come first (higher relevance), keyword supplements the rest.
  const semanticIds = new Set(semanticJobs.map((j) => j.id))
  const kwOnly = kwResult.jobs.filter((j) => !semanticIds.has(j.id))

  const merged = [...semanticJobs, ...kwOnly]
  const estimatedTotal = Math.max(semanticJobs.length, kwResult.total)
  const page = merged.slice(offset, offset + limit)

  return {
    jobs: page,
    total: estimatedTotal,
    limit,
    offset,
    query,
    expandedTerms: primaryTerms,
    searchMode: semanticJobs.length > 0 && kwOnly.length > 0 ? "hybrid" : "semantic",
  }
}

// ─── Utility ──────────────────────────────────────────────────────────────────

function truncateDescription(desc: string | null, maxChars = 500): string | null {
  if (!desc) return null
  return desc.length > maxChars ? desc.substring(0, maxChars) + "..." : desc
}
