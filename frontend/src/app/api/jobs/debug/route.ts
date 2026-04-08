/**
 * GET /api/jobs/debug
 *
 * Diagnostic endpoint — shows exactly what is in the Job table so you can
 * understand why a search might return zero results.
 *
 * Returns:
 *  - total job count
 *  - status distribution
 *  - how many have search_vector populated
 *  - how many have embeddings
 *  - how many have null titles / null descriptions
 *  - 10 sample job titles
 *  - live test: does "q" param match any jobs?
 */

import { NextRequest, NextResponse } from "next/server"
import { getServerSession } from "next-auth/next"
import { authOptions } from "@/lib/auth"
import { prisma } from "@/lib/prisma"
import { Prisma } from "@prisma/client"

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
  }

  const { searchParams } = new URL(request.url)
  const testQuery = searchParams.get("q")?.trim()

  try {
    // ── 1. Basic counts ───────────────────────────────────────────────────────
    const [
      totalCount,
      statusCounts,
      hasSearchVector,
      hasEmbedding,
      nullTitle,
      nullDescription,
      sampleJobs,
    ] = await Promise.all([
      prisma.$queryRaw<[{ count: bigint }]>(
        Prisma.sql`SELECT COUNT(*) AS count FROM "Job"`
      ),
      prisma.$queryRaw<Array<{ status: string; count: bigint }>>(
        Prisma.sql`SELECT status, COUNT(*) AS count FROM "Job" GROUP BY status ORDER BY count DESC`
      ),
      prisma.$queryRaw<[{ count: bigint }]>(
        Prisma.sql`SELECT COUNT(*) AS count FROM "Job" WHERE search_vector IS NOT NULL`
      ),
      prisma.$queryRaw<[{ count: bigint }]>(
        Prisma.sql`SELECT COUNT(*) AS count FROM "Job" WHERE embedding IS NOT NULL`
      ),
      prisma.$queryRaw<[{ count: bigint }]>(
        Prisma.sql`SELECT COUNT(*) AS count FROM "Job" WHERE title IS NULL`
      ),
      prisma.$queryRaw<[{ count: bigint }]>(
        Prisma.sql`SELECT COUNT(*) AS count FROM "Job" WHERE description IS NULL`
      ),
      prisma.$queryRaw<Array<{ id: string; title: string | null; status: string; has_embedding: boolean; has_search_vector: boolean }>>(
        Prisma.sql`
          SELECT
            id,
            title,
            status,
            (embedding IS NOT NULL) AS has_embedding,
            (search_vector IS NOT NULL) AS has_search_vector
          FROM "Job"
          ORDER BY scraped_at DESC
          LIMIT 10
        `
      ),
    ])

    const total = Number(totalCount[0].count)

    // ── 2. Optional: test a specific query ────────────────────────────────────
    let queryTest: object | null = null
    if (testQuery) {
      const term = `%${testQuery}%`

      const [titleMatch, descMatch, skillsMatch, ftsMatch, ilikeAnyMatch] = await Promise.all([
        // Direct title ILIKE
        prisma.$queryRaw<[{ count: bigint }]>(
          Prisma.sql`SELECT COUNT(*) AS count FROM "Job" WHERE title ILIKE ${term}`
        ),
        // Description ILIKE
        prisma.$queryRaw<[{ count: bigint }]>(
          Prisma.sql`SELECT COUNT(*) AS count FROM "Job" WHERE description ILIKE ${term}`
        ),
        // Skills array
        prisma.$queryRaw<[{ count: bigint }]>(
          Prisma.sql`SELECT COUNT(*) AS count FROM "Job" WHERE ${testQuery} = ANY(skills)`
        ),
        // Full-text (if search_vector exists)
        prisma.$queryRaw<[{ count: bigint }]>(
          Prisma.sql`SELECT COUNT(*) AS count FROM "Job" WHERE search_vector IS NOT NULL AND search_vector @@ plainto_tsquery('english', ${testQuery})`
        ).catch(() => [{ count: BigInt(0) }]),
        // ILIKE on title + description combined (no status filter)
        prisma.$queryRaw<[{ count: bigint }]>(
          Prisma.sql`SELECT COUNT(*) AS count FROM "Job" WHERE title ILIKE ${term} OR description ILIKE ${term}`
        ),
      ])

      // Also get 5 sample matching jobs
      const matchingSamples = await prisma.$queryRaw<Array<{ id: string; title: string | null; status: string; company: string | null }>>(
        Prisma.sql`
          SELECT id, title, status, company
          FROM "Job"
          WHERE title ILIKE ${term} OR description ILIKE ${term}
          ORDER BY scraped_at DESC
          LIMIT 5
        `
      )

      queryTest = {
        query: testQuery,
        titleMatch: Number(titleMatch[0].count),
        descriptionMatch: Number(descMatch[0].count),
        skillsMatch: Number(skillsMatch[0].count),
        fullTextMatch: Number(ftsMatch[0].count),
        titleOrDescMatch: Number(ilikeAnyMatch[0].count),
        sampleMatches: matchingSamples,
      }
    }

    return NextResponse.json({
      database: {
        totalJobs: total,
        statusDistribution: statusCounts.map((r) => ({
          status: r.status,
          count: Number(r.count),
        })),
        withSearchVector: Number(hasSearchVector[0].count),
        withEmbedding: Number(hasEmbedding[0].count),
        withNullTitle: Number(nullTitle[0].count),
        withNullDescription: Number(nullDescription[0].count),
        searchVectorCoverage: total > 0
          ? `${Math.round((Number(hasSearchVector[0].count) / total) * 100)}%`
          : "0%",
        embeddingCoverage: total > 0
          ? `${Math.round((Number(hasEmbedding[0].count) / total) * 100)}%`
          : "0%",
      },
      recentJobs: sampleJobs,
      queryTest,
    })
  } catch (err) {
    console.error("[Debug] Error:", err)
    return NextResponse.json(
      { error: "Debug query failed", detail: String(err) },
      { status: 500 }
    )
  }
}
