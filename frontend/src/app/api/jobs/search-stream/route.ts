import { NextRequest } from "next/server"
import { getServerSession } from "next-auth/next"
import { authOptions } from "@/lib/auth"
import { JobSearchLimitService } from "@/lib/job-search-limit-service"
import { scrapedPostSearch } from "@/lib/semantic-search"
import { expandSearchQuery, parseMultiKeywordQuery } from "@/lib/skill-taxonomy"

const encoder = new TextEncoder()

function sseChunk(data: object): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(data)}\n\n`)
}

export async function GET(request: NextRequest) {
  const session = await getServerSession(authOptions)
  if (!session?.user?.id) {
    return new Response(
      `data: ${JSON.stringify({ type: "error", message: "Unauthorized" })}\n\n`,
      { status: 401, headers: { "Content-Type": "text/event-stream" } }
    )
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
    return new Response(
      `data: ${JSON.stringify({ type: "error", message: "Query required" })}\n\n`,
      { status: 400, headers: { "Content-Type": "text/event-stream" } }
    )
  }

  if (offset === 0) {
    const { allowed, info } = await JobSearchLimitService.checkAndIncrement(userId)
    if (!allowed) {
      return new Response(
        `data: ${JSON.stringify({ type: "error", message: "Daily search limit reached", limitInfo: info })}\n\n`,
        { status: 429, headers: { "Content-Type": "text/event-stream" } }
      )
    }
  }

  const segments = parseMultiKeywordQuery(query)
  const primaryTerms = expandSearchQuery(segments[0])

  const stream = new ReadableStream({
    async start(controller) {
      const signal = request.signal

      const send = (data: object) => {
        if (signal.aborted) return
        try {
          controller.enqueue(sseChunk(data))
        } catch {
          // client disconnected
        }
      }

      try {
        // ── Check before Phase 1 ─────────────────────────────────────────────
        if (signal.aborted) {
          controller.close()
          return
        }

        send({ type: "status", phase: "keyword", message: "Searching database..." })

        const kwResult = await scrapedPostSearch({
          query,
          limit: limit + offset + 20,
          offset: 0,
          location,
          jobType,
          experienceLevel,
        })

        // ── Check after DB query ─────────────────────────────────────────────
        if (signal.aborted) {
          console.log(`[SearchStream] Client disconnected after keyword search — userId=${userId}`)
          controller.close()
          return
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
          variants: [query],
          limitInfo,
        })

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