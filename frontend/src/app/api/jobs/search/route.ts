import { NextRequest, NextResponse } from "next/server"
import { getServerSession } from "next-auth/next"
import { authOptions } from "@/lib/auth"
import { hybridJobSearch, scrapedPostSearch } from "@/lib/semantic-search"
import { JobSearchLimitService } from "@/lib/job-search-limit-service"

/**
 * GET /api/jobs/search?q=keyword&limit=20&offset=0&location=...&job_type=...&experience_level=...
 *
 * Hybrid semantic job search with daily rate limiting per subscription plan:
 *   FREE    → 10 new searches / day
 *   PREMIUM → 25 new searches / day
 *   PRO     → 50 new searches / day
 *
 * Only `offset=0` (i.e. fresh queries) consume the daily quota.
 * Pagination / "load more" requests (offset > 0) are always free.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const userId = session.user.id as string

    const { searchParams } = new URL(request.url)
    const query = searchParams.get("q")?.trim()
    const limit = Math.min(parseInt(searchParams.get("limit") || "20"), 100)
    const offset = parseInt(searchParams.get("offset") || "0")
    const location = searchParams.get("location")?.trim() || undefined
    const jobType = searchParams.get("job_type")?.trim() || undefined
    const experienceLevel = searchParams.get("experience_level")?.trim() || undefined

    if (!query) {
      return NextResponse.json({ error: "Search query is required" }, { status: 400 })
    }

    // Only count fresh searches (offset = 0) against the daily quota.
    // "Load More" pagination requests don't consume quota.
    if (offset === 0) {
      const { allowed, info } = await JobSearchLimitService.checkAndIncrement(userId)
      if (!allowed) {
        return NextResponse.json(
          {
            error: "Daily search limit reached",
            limitInfo: info,
          },
          { status: 429 }
        )
      }
    }

    let result = await hybridJobSearch({ query, limit, offset, location, jobType, experienceLevel })

    // If Job table returns nothing, search ScrapedPost directly
    if (result.total === 0) {
      result = await scrapedPostSearch({ query, limit, offset, location, jobType, experienceLevel })
    }

    // Attach limit info to every response so the client can update the badge
    const limitInfo = await JobSearchLimitService.getLimitInfo(userId)

    return NextResponse.json({ ...result, limitInfo })
  } catch (error) {
    console.error("Job search error:", error)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}
