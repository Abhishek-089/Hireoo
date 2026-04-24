import { Prisma } from "@prisma/client"
import type { Prisma as PrismaTypes } from "@prisma/client"
import { EmbeddingsService } from "./embeddings"
import { prisma } from "./prisma"
import { expandSearchQuery, generateQueryVariants, parseMultiKeywordQuery, GENERIC_ROLE_SUFFIXES } from "./skill-taxonomy"

const TITLE_TWO_LETTER_ABBREVS = new Set([
  "ui", "ux", "ai", "it", "qa", "pm", "hr", "vp",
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

// ─── Utility ──────────────────────────────────────────────────────────────────

function truncateDescription(desc: string | null, maxChars = 500): string | null {
  if (!desc) return null
  return desc.length > maxChars ? desc.substring(0, maxChars) + "..." : desc
}

// ✅ IMPROVED — looks for actual job title patterns
function extractTitleFromText(text: string): string | null {
  const lines = text.split('\n').map(l => l.trim()).filter(l => l.length > 5 && l.length < 80)

  // Common job title keywords to look for
  const JOB_SIGNALS = [
    'developer', 'engineer', 'designer', 'analyst', 'manager', 'writer',
    'intern', 'lead', 'architect', 'consultant', 'specialist', 'executive',
    'officer', 'director', 'coordinator', 'associate', 'senior', 'junior',
    'full stack', 'frontend', 'backend', 'devops', 'data', 'product',
    'marketing', 'sales', 'hr', 'finance', 'content', 'seo', 'ui', 'ux'
  ]

  // Find first line that looks like a job title
  const titleLine = lines.find(line => {
    const lower = line.toLowerCase()
    // Must contain a job signal word
    const hasJobWord = JOB_SIGNALS.some(signal => lower.includes(signal))
    // Must not be a person's name (contains • or @ or linkedin indicators)
    const isPersonName = line.includes('•') || line.includes('@') ||
      line.includes('3rd+') || line.includes('1st') ||
      line.includes('2nd') || line.toLowerCase().includes('linkedin')
    return hasJobWord && !isPersonName
  })

  return titleLine ?? lines[0] ?? null
}

// ✅ IMPROVED — better company extraction
function extractCompanyFromText(text: string): string | null {
  // Try common patterns
  const patterns = [
    /(?:at|@)\s+([A-Z][A-Za-z0-9\s&.,]{2,40})(?:\s*[|\-•]|$)/m,
    /(?:company|organization|employer)[:\s]+([A-Z][A-Za-z0-9\s&.,]{2,40})/im,
    /([A-Z][A-Za-z0-9\s&.,]{2,40})\s+(?:is hiring|are hiring|we are hiring)/im,
    /hiring\s+(?:at|for)\s+([A-Z][A-Za-z0-9\s&.,]{2,40})/im,
  ]

  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (match?.[1]) {
      const company = match[1].trim()
      // Filter out false positives
      if (company.length >= 3 && company.length <= 50) {
        return company
      }
    }
  }
  return null
}

// ─── Deduplication ────────────────────────────────────────────────────────────

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '') // remove special chars
    .replace(/\s+/g, ' ')         // collapse whitespace
    .trim()
    .substring(0, 200)            // first 200 chars as fingerprint
}

function deduplicateByContent(jobs: JobResult[]): JobResult[] {
  const seen = new Set<string>()
  return jobs.filter(job => {
    // Create fingerprint from description first 200 chars
    const raw = job.description ?? job.title ?? ""
    const fingerprint = normalizeText(raw)

    if (!fingerprint || fingerprint.length < 20) return true // keep if too short to compare

    // Check if we've seen very similar content before
    // Compare against all seen fingerprints for similarity
    for (const seenPrint of seen) {
      if (isSimilar(fingerprint, seenPrint)) return false // duplicate — skip
    }

    seen.add(fingerprint)
    return true
  })
}

function isSimilar(a: string, b: string): boolean {
  // Quick check — if first 100 chars are identical, it's a duplicate
  if (a.substring(0, 100) === b.substring(0, 100)) return true

  // Count matching words
  const wordsA = new Set(a.split(' ').filter(w => w.length > 4))
  const wordsB = new Set(b.split(' ').filter(w => w.length > 4))

  if (wordsA.size === 0 || wordsB.size === 0) return false

  let matches = 0
  for (const word of wordsA) {
    if (wordsB.has(word)) matches++
  }

  // If 80% of words match, consider it a duplicate
  const similarity = matches / Math.min(wordsA.size, wordsB.size)
  return similarity >= 0.8
}

// ─── Cache helpers ────────────────────────────────────────────────────────────

const CACHE_TTL_SECONDS = 60 * 60 * 24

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
    // ignore
  }
}

// ─── ScrapedPost GIN search ───────────────────────────────────────────────────

export async function scrapedPostSearch(options: JobSearchOptions): Promise<JobSearchResponse> {
  const { query, limit, offset } = options
  const terms = expandSearchQuery(query)

  const coreWords = query.toLowerCase()
    .split(/\s+/)
    .filter(w => w.length >= 3)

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

  const jobs: JobResult[] = (posts as any[]).map(post => {
    const text = post.text.toLowerCase()
    const queryWords = query.toLowerCase().split(/\s+/).filter((w: string) => w.length >= 3)
    const titleArea = text.substring(0, 500)
    const titleHits = queryWords.filter((w: string) => titleArea.includes(w)).length
    const relevanceScore = Math.round((titleHits / queryWords.length) * 100)

    return {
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
      relevance_score: relevanceScore,
    }
  })

  const sortedJobs = jobs.sort((a, b) =>
    (b.relevance_score ?? 0) - (a.relevance_score ?? 0)
  )
  // Deduplicate by content similarity
  const deduplicatedJobs = deduplicateByContent(sortedJobs)

  // Filter out low relevance posts — must score at least 50%
  const filteredJobs = deduplicatedJobs.filter(job => (job.relevance_score ?? 0) >= 50)
  const finalJobs = filteredJobs.length > 0 ? filteredJobs : deduplicatedJobs.slice(0, 5)

  return {
    jobs: finalJobs,
    total: finalJobs.length,
    limit,
    offset,
    query,
    expandedTerms: terms,
    searchMode: 'keyword',
  }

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

// ─── pgvector search ──────────────────────────────────────────────────────────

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

  const boostTerms = expandedTerms.slice(0, 6)
  const boostParts = boostTerms.map(
    (term) =>
      Prisma.sql`(CASE WHEN LOWER(j.title) LIKE LOWER(${"%" + term + "%"}) THEN 0.12 ELSE 0 END)
               + (CASE WHEN j.skills && ARRAY[${term}]::text[] THEN 0.08 ELSE 0 END)`
  )
  const keywordBoost = boostParts.length > 0 ? Prisma.join(boostParts, " + ") : Prisma.sql`0`

  const rows = await prisma.$queryRaw<Array<{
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
          (1 - (j.embedding <=> ${vectorLiteral}::vector(1536))) * 0.8
          + (${keywordBoost}) * 0.2
        AS NUMERIC), 4
      ) AS semantic_score
    FROM "Job" j
    WHERE ${whereClause}
    ORDER BY j.embedding <=> ${vectorLiteral}::vector(1536) ASC
    LIMIT ${fetchLimit}
  `
  )

  return rows
    .filter((r) => parseFloat(r.semantic_score) >= 0.15)
    .map((r) => ({
      ...r,
      description: truncateDescription(r.description),
      relevance_score: Math.round(parseFloat(r.semantic_score) * 100),
    }))
}

// ─── Keyword search ───────────────────────────────────────────────────────────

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

async function ftsJobSearch(
  searchText: string,
  opts: FtsSearchOpts
): Promise<{ jobs: JobResult[]; total: number } | null> {
  const q = searchText.trim()
  if (q.length < 2) return null

  const { limit, offset, location, jobType, experienceLevel, skipStatusFilter } = opts
  const statusCond = skipStatusFilter ? Prisma.sql`TRUE` : Prisma.sql`j.status = 'active'`
  const locCond = location ? Prisma.sql`AND j.location ILIKE ${"%" + location + "%"}` : Prisma.empty
  const typeCond = jobType ? Prisma.sql`AND j.job_type ILIKE ${"%" + jobType + "%"}` : Prisma.empty
  const expCond = experienceLevel ? Prisma.sql`AND j.experience_level ILIKE ${"%" + experienceLevel + "%"}` : Prisma.empty

  try {
    const [countRow, rows] = await Promise.all([
      prisma.$queryRaw<[{ count: bigint }]>(
        Prisma.sql`
          WITH sq AS (SELECT plainto_tsquery('english'::regconfig, ${q}) AS tsq)
          SELECT COUNT(*)::bigint AS count
          FROM "Job" j, sq
          WHERE ${statusCond} AND j.search_vector @@ sq.tsq
          ${locCond} ${typeCond} ${expCond}
        `
      ),
      prisma.$queryRaw<Array<{
        id: string; title: string | null; company: string | null
        location: string | null; description: string | null; skills: string[]
        salary_range: string | null; job_type: string | null
        experience_level: string | null; source_url: string | null
        application_url: string | null; posted_date: Date | null
        scraped_at: Date; fts_rank: number
      }>>(
        Prisma.sql`
          WITH sq AS (SELECT plainto_tsquery('english'::regconfig, ${q}) AS tsq)
          SELECT j.id, j.title, j.company, j.location, j.description,
            j.skills, j.salary_range, j.job_type, j.experience_level,
            j.source_url, j.application_url, j.posted_date, j.scraped_at,
            ts_rank_cd(j.search_vector, sq.tsq, 32)::float AS fts_rank
          FROM "Job" j, sq
          WHERE ${statusCond} AND j.search_vector @@ sq.tsq
          ${locCond} ${typeCond} ${expCond}
          ORDER BY fts_rank DESC, j.posted_date DESC NULLS LAST, j.scraped_at DESC
          LIMIT ${limit} OFFSET ${offset}
        `
      ),
    ])

    const total = Number(countRow[0]?.count ?? 0)
    if (total === 0 && rows.length === 0) return { jobs: [], total: 0 }

    return {
      jobs: rows.map((r) => ({
        id: r.id, title: r.title, company: r.company, location: r.location,
        description: truncateDescription(r.description), skills: r.skills,
        salary_range: r.salary_range, job_type: r.job_type,
        experience_level: r.experience_level, source_url: r.source_url,
        application_url: r.application_url, posted_date: r.posted_date,
        scraped_at: r.scraped_at,
        relevance_score: Math.min(99, Math.round(52 + Math.min(2.5, r.fts_rank) * 18)),
      })),
      total,
    }
  } catch (err) {
    console.warn("[KeywordSearch] FTS skipped:", err)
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
  for (const j of fts.jobs) { if (!seen.has(j.id)) { seen.add(j.id); merged.push(j) } }
  for (const j of kw.jobs) { if (!seen.has(j.id)) { seen.add(j.id); merged.push({ ...j, relevance_score: j.relevance_score ?? 40 }) } }
  return { jobs: merged, total: Math.max(fts.total, kw.total) }
}

export async function keywordSearch(
  opts: KeywordSearchOptions
): Promise<{ jobs: JobResult[]; total: number }> {
  const {
    expandedTerms, primaryQuery, limit, offset,
    location, jobType, experienceLevel, excludeIds, skipStatusFilter = false,
  } = opts

  const allTerms = [...new Set([primaryQuery, ...expandedTerms])]
    .filter((t) => t.length >= 2)
    .sort((a, b) => b.length - a.length)

  const titleTerms = [primaryQuery, ...expandedTerms.filter(t =>
    t.includes(primaryQuery) || primaryQuery.includes(t)
  )].slice(0, 5)

  const primaryWords = primaryQuery.toLowerCase().split(/\s+/)
    .filter((w) => w.length >= 3 || TITLE_TWO_LETTER_ABBREVS.has(w))

  const orConditions: PrismaTypes.JobWhereInput[] = []

  for (const term of titleTerms) {
    orConditions.push({ title: { contains: term, mode: "insensitive" } })
  }
  for (const word of primaryWords) {
    if (!GENERIC_ROLE_SUFFIXES.has(word)) {
      orConditions.push({ title: { contains: word, mode: "insensitive" } })
    }
  }
  orConditions.push({ description: { contains: primaryQuery, mode: "insensitive" } })

  const primarySkillTerms = primaryQuery.toLowerCase().split(/\s+/)
    .filter(w => w.length >= 3 && !GENERIC_ROLE_SUFFIXES.has(w))
  if (primarySkillTerms.length > 0) {
    orConditions.push({ skills: { hasSome: primarySkillTerms } })
  }

  const andConditions: PrismaTypes.JobWhereInput[] = [{ OR: orConditions }]
  if (!skipStatusFilter) andConditions.push({ status: "active" })
  if (location) andConditions.push({ location: { contains: location, mode: "insensitive" } })
  if (jobType) andConditions.push({ job_type: { contains: jobType, mode: "insensitive" } })
  if (experienceLevel) andConditions.push({ experience_level: { contains: experienceLevel, mode: "insensitive" } })
  if (excludeIds && excludeIds.size > 0) andConditions.push({ id: { notIn: Array.from(excludeIds) } })

  const whereClause: PrismaTypes.JobWhereInput = { AND: andConditions }

  try {
    const [total, jobRows] = await Promise.all([
      prisma.job.count({ where: whereClause }),
      prisma.job.findMany({
        where: whereClause,
        select: {
          id: true, title: true, company: true, location: true,
          description: true, skills: true, salary_range: true,
          job_type: true, experience_level: true, source_url: true,
          application_url: true, posted_date: true, scraped_at: true,
        },
        orderBy: [{ posted_date: "desc" }, { scraped_at: "desc" }],
        take: limit,
        skip: offset,
      }),
    ])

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
      jobs: sorted.map((job) => ({ ...job, description: truncateDescription(job.description) })),
      total,
    }
  } catch (err) {
    console.error(`[KeywordSearch] Error for "${primaryQuery}":`, err)
    return { jobs: [], total: 0 }
  }
}

export async function parallelKeywordSearch(
  queries: string[],
  opts: Omit<KeywordSearchOptions, "expandedTerms" | "primaryQuery" | "excludeIds">
): Promise<{ jobs: JobResult[]; total: number }> {
  const searches = queries.map((q) => {
    const terms = expandSearchQuery(q)
    return keywordSearch({ ...opts, expandedTerms: terms, primaryQuery: q }).catch(() => ({
      jobs: [] as JobResult[], total: 0,
    }))
  })

  const results = await Promise.all(searches)
  const hitCount = new Map<string, number>()
  const jobMap = new Map<string, JobResult>()

  for (const { jobs } of results) {
    for (const job of jobs) {
      hitCount.set(job.id, (hitCount.get(job.id) || 0) + 1)
      if (!jobMap.has(job.id)) jobMap.set(job.id, job)
    }
  }

  const merged = Array.from(jobMap.values()).sort((a, b) => {
    const diff = (hitCount.get(b.id) || 0) - (hitCount.get(a.id) || 0)
    if (diff !== 0) return diff
    const dateA = a.posted_date ?? a.scraped_at
    const dateB = b.posted_date ?? b.scraped_at
    return new Date(dateB).getTime() - new Date(dateA).getTime()
  })

  const totalVariants = queries.length
  merged.forEach((job) => {
    const hits = hitCount.get(job.id) || 1
    job.relevance_score = Math.round((hits / totalVariants) * 70) + 10
  })

  return { jobs: merged, total: Math.max(0, ...results.map((r) => r.total)) }
}

async function parallelKeywordSearchWithFts(
  variants: string[],
  opts: Omit<KeywordSearchOptions, "expandedTerms" | "primaryQuery" | "excludeIds">,
  ftsQueryText: string
): Promise<{ jobs: JobResult[]; total: number }> {
  const [fts, kw] = await Promise.all([
    ftsJobSearch(ftsQueryText, {
      limit: opts.limit, offset: opts.offset, location: opts.location,
      jobType: opts.jobType, experienceLevel: opts.experienceLevel,
      skipStatusFilter: opts.skipStatusFilter,
    }),
    parallelKeywordSearch(variants, opts),
  ])
  return mergeFtsWithKeyword(fts, kw)
}

async function keywordSearchWithFallback(
  variants: string[],
  opts: Omit<KeywordSearchOptions, "expandedTerms" | "primaryQuery" | "excludeIds">,
  originalQuery?: string
): Promise<{ jobs: JobResult[]; total: number }> {
  const ftsText = (originalQuery ?? variants[0] ?? "").trim()

  const result = await parallelKeywordSearchWithFts(variants, { ...opts, skipStatusFilter: false }, ftsText)
  if (result.total > 0) return result

  console.log("[Search] 0 results with status=active — retrying without status filter")
  const result2 = await parallelKeywordSearchWithFts(variants, { ...opts, skipStatusFilter: true }, ftsText)
  if (result2.total > 0) return result2

  if (originalQuery) {
    const words = originalQuery.toLowerCase().split(/[\s,;|/]+/)
      .filter((w) => w.length >= 3 || TITLE_TWO_LETTER_ABBREVS.has(w))
      .slice(0, 4)

    if (words.length > 0 && words.join(" ") !== originalQuery.toLowerCase().trim()) {
      console.log(`[Search] Still 0 — trying individual words: [${words.join(", ")}]`)
      const result3 = await parallelKeywordSearchWithFts(
        [...new Set(words)], { ...opts, skipStatusFilter: true }, originalQuery.trim()
      )
      if (result3.total > 0) return result3
    }
  }

  return { jobs: [], total: 0 }
}

// ─── Main hybrid search ───────────────────────────────────────────────────────

export async function hybridJobSearch(options: JobSearchOptions): Promise<JobSearchResponse> {
  const { query, limit, offset, location, jobType, experienceLevel } = options

  const segments = parseMultiKeywordQuery(query)
  const isMultiKeyword = segments.length > 1
  const queryVariants = generateQueryVariants(query)

  if (isMultiKeyword) {
    segments.forEach((s) => {
      if (!queryVariants.includes(s)) queryVariants.unshift(s)
    })
  }

  const primaryTerms = expandSearchQuery(segments[0])
  const embeddingQuery = isMultiKeyword ? segments[0] : query

  const [kwResult, embedding] = await Promise.all([
    keywordSearchWithFallback(
      queryVariants,
      { limit: limit + offset + 20, offset: 0, location, jobType, experienceLevel },
      query
    ),
    Promise.race([
      getQueryEmbedding(embeddingQuery),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 3000))
    ])
  ])

  if (kwResult.total === 0 && !embedding) {
    console.log("[Search] No Job table results — using ScrapedPost search")
    return await scrapedPostSearch({ query, limit, offset, location, jobType, experienceLevel })
  }

  if (!embedding) {
    const page = kwResult.jobs.slice(offset, offset + limit)
    return { jobs: page, total: kwResult.total, limit, offset, query, expandedTerms: primaryTerms, searchMode: "keyword" }
  }

  let semanticJobs: JobResult[] = []
  try {
    semanticJobs = await vectorSearch({
      embedding, expandedTerms: primaryTerms,
      fetchLimit: (offset + limit) * 3, location, jobType, experienceLevel,
    })
  } catch (err) {
    console.warn("[SemanticSearch] pgvector query failed:", err)
  }

  if (semanticJobs.length === 0) {
    if (kwResult.total === 0) {
      console.log("[Search] Job table empty — falling back to ScrapedPost search")
      return await scrapedPostSearch({ query, limit, offset, location, jobType, experienceLevel })
    }
    const page = kwResult.jobs.slice(offset, offset + limit)
    return { jobs: page, total: kwResult.total, limit, offset, query, expandedTerms: primaryTerms, searchMode: "keyword" }
  }

  const semanticIds = new Set(semanticJobs.map((j) => j.id))
  const kwOnly = kwResult.jobs.filter((j) => !semanticIds.has(j.id))
  const mergedJobs = [...semanticJobs, ...kwOnly]
  const page = mergedJobs.slice(offset, offset + limit)

  return {
    jobs: page,
    total: Math.max(semanticJobs.length, kwResult.total),
    limit, offset, query,
    expandedTerms: primaryTerms,
    searchMode: semanticJobs.length > 0 && kwOnly.length > 0 ? "hybrid" : "semantic",
  }
}