import { NextRequest, NextResponse } from "next/server"
import { getServerSession } from "next-auth/next"
import { authOptions } from "@/lib/auth"
import { JobSearchLimitService } from "@/lib/job-search-limit-service"

/**
 * GET /api/jobs/search-limit
 *
 * Returns the current daily search limit status for the authenticated user.
 * Used by the frontend to render the search quota badge without triggering a search.
 */
export async function GET(_request: NextRequest) {
  try {
    const session = await getServerSession(authOptions)
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const info = await JobSearchLimitService.getLimitInfo(session.user.id as string)
    return NextResponse.json(info)
  } catch (error) {
    console.error("Search limit check error:", error)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}
