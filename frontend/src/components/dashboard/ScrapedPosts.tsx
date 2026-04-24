import { ScrapedPostsClient } from "./ScrapedPostsClient"
import { getServerSession } from "next-auth/next"
import { authOptions } from "@/lib/auth"
import { prisma } from "@/lib/prisma"
import { isPublicJobTablePresent } from "@/lib/job-table-available"
import { extractEmails } from "@/lib/utils"
import { isDeliveryFailureOrSystemMessage } from "@/lib/email-thread-filters"

function deduplicatePostsByContent(posts: any[]): any[] {
  const seen = new Set<string>()
  return posts.filter(post => {
    const raw = (post.text ?? "").toLowerCase()
      .replace(/[^a-z0-9\s]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .substring(0, 150)
    if (raw.length < 20) return true
    if (seen.has(raw)) return false
    seen.add(raw)
    return true
  })
}

export async function ScrapedPosts({
  page = 1,
  userId: userIdProp,
}: {
  page?: number
  /** When set (e.g. job-matches page), skips a second getServerSession call. */
  userId?: string
}) {
  const session = userIdProp ? null : await getServerSession(authOptions)
  const userId = userIdProp ?? (session?.user as any)?.id

  if (!userId) {
    return null
  }

  const pageSize = 10
  const currentPage = page < 1 ? 1 : page

  let rawPosts: any[] = []
  let rawAppliedPosts: any[] = []
  let totalCount = 0
  const jobTableOk = await isPublicJobTablePresent(prisma)

  try {
    // Show ALL previously qualified unapplied posts (not just today's window).
    // The daily limit only controls how many NEW posts get shown_to_user: true
    // each day (enforced in scraped-post-matching.ts). Here we display everything
    // the user has ever qualified for so they can still apply to past-day results.
    const baseMatchWhere = {
      user_id: userId,
      applied: false,
      shown_to_user: true,
      // Only fetch posts whose text contains an email address (DB-level filter)
      scrapedPost: {
        text: { contains: '@' }
      },
    }

    const skip = (currentPage - 1) * pageSize

    const appliedScrapedPostInclude = {
      ...(jobTableOk ? { job: true as const } : {}),
      applications: {
        where: {
          user_id: userId,
        },
        select: {
          id: true,
          sent_at: true,
          gmail_thread_id: true,
          hr_email: true,
        },
        orderBy: { sent_at: "desc" as const },
        take: 1,
      },
    }

    const [rows, rawCount, appliedRows] = await Promise.all([
      prisma.scrapedPostMatch.findMany({
        where: baseMatchWhere,
        include: {
          scrapedPost: {
            include: jobTableOk ? { job: true as const } : {},
          },
        },
        orderBy: { shown_at: "desc" },
        skip,
        take: pageSize,
      }),

      prisma.scrapedPostMatch.count({
        where: baseMatchWhere,
      }),

      prisma.scrapedPostMatch.findMany({
        where: {
          user_id: userId,
          applied: true,
          scrapedPost: { text: { contains: '@' } },
        },
        include: {
          scrapedPost: {
            include: appliedScrapedPostInclude,
          },
        },
        orderBy: { applied_at: "desc" },
        take: 20,
      }),
    ])

    // Helper to map match to post structure


    const mapMatchToPost = (match: any) => ({
      id: match.scrapedPost.id,
      text: match.text_content || match.scrapedPost.text,
      post_url: match.scrapedPost.post_url,
      created_at: match.scrapedPost.created_at,
      match_score: match.match_score,
      match_quality: match.match_quality,
      matched_at: match.matched_at,
      applied: match.applied,
      applied_at: match.applied_at,
      job: match.scrapedPost.job,
      applications: match.scrapedPost.applications || []
    });

    rawPosts = rows.map(mapMatchToPost)
    rawAppliedPosts = appliedRows.map(mapMatchToPost)
    totalCount = rawCount

  } catch (error) {
    console.error("ScrapedPosts failed to load from database:", error)
    rawPosts = []
    rawAppliedPosts = []
    totalCount = 0
  }

  // Helper to format post with job data if available
  const enrichPost = (post: any) => {
    // Check if we have enriched job data
    const job = post.job;
    const isEnriched = !!job;

    return {
      id: post.id,
      text: post.text || "",
      postUrl: post.post_url,
      emails: extractEmails(post.text || ""),
      createdAt: post.created_at.toISOString(),
      matchScore: post.match_score ?? null,
      matchQuality: post.match_quality ?? null,
      applied: post.applied === true,
      appliedAt: post.applied_at,
      isEnriched: isEnriched,
      jobData: job ? {
        title: job.title,
        company: job.company,
        location: job.location,
        skills: job.skills,
        salary: job.salary_range,
        postedDate: job.posted_date?.toISOString(),
        description: job.description
      } : null
    };
  }

  // Process non-applied posts — only include posts that have at least one email
  // ✅ FIXED
  const allPosts = rawPosts
    .map((post: any) => enrichPost(post))
    .filter((post: any) => post.emails.length > 0)

  const posts = deduplicatePostsByContent(allPosts)


  // Add this deduplication
  const deduped = deduplicatePostsByContent(posts)

  type ReplyRow = {
    id: string
    from_email: string
    subject: string
    body_text: string
    received_at: Date
    is_read: boolean
  }

  const gmailThreadIds = [
    ...new Set(
      rawAppliedPosts
        .map((p: any) => p.applications[0]?.gmail_thread_id as string | undefined)
        .filter((id): id is string => Boolean(id))
    ),
  ]

  const repliesByGmailThreadId = new Map<string, ReplyRow[]>()

  if (gmailThreadIds.length > 0) {
    try {
      const threads = await prisma.emailThread.findMany({
        where: { user_id: userId, gmail_thread_id: { in: gmailThreadIds } },
        select: { id: true, gmail_thread_id: true },
      })
      const threadIds = threads.map((t) => t.id)

      if (threadIds.length > 0) {
        const emailLogs = await prisma.emailLog.findMany({
          where: {
            user_id: userId,
            thread_id: { in: threadIds },
            direction: 'received',
          },
          select: {
            id: true,
            thread_id: true,
            from_email: true,
            subject: true,
            snippet: true,
            sent_at: true,
          },
        })

        const logsByThread = new Map<string, typeof emailLogs>()
        for (const log of emailLogs) {
          const list = logsByThread.get(log.thread_id) ?? []
          list.push(log)
          logsByThread.set(log.thread_id, list)
        }

        for (const t of threads) {
          const list = (logsByThread.get(t.id) ?? []).sort(
            (a, b) => b.sent_at.getTime() - a.sent_at.getTime()
          )
          const replies: ReplyRow[] = []
          for (const log of list) {
            if (replies.length >= 5) break
            if (
              isDeliveryFailureOrSystemMessage({
                fromHeader: log.from_email || '',
                subject: log.subject || '',
                snippet: log.snippet || '',
              })
            ) {
              continue
            }
            replies.push({
              id: log.id,
              from_email: log.from_email,
              subject: log.subject,
              body_text: log.snippet || '',
              received_at: log.sent_at,
              is_read: false,
            })
          }
          repliesByGmailThreadId.set(t.gmail_thread_id, replies)
        }
      }
    } catch (error) {
      console.error('Error batch-fetching email replies:', error)
    }
  }

  const appliedPosts = rawAppliedPosts.map((post: any) => {
    const enriched = enrichPost(post)
    const application = post.applications[0]
    const gid = application?.gmail_thread_id as string | undefined
    const replies = gid ? repliesByGmailThreadId.get(gid) ?? [] : []

    return {
      ...enriched,
      applied: true,
      appliedAt: post.applied_at || application?.sent_at || null,
      applicationId: application?.id || null,
      hrEmail: application?.hr_email || null,
      threadId: application?.gmail_thread_id || null,
      replies,
      hasReplies: replies.length > 0,
    }
  })

  const totalPages = totalCount > 0 ? Math.ceil(totalCount / pageSize) : 1
  const showingFrom =
    totalCount === 0 ? 0 : (currentPage - 1) * pageSize + 1
  const showingTo = totalCount === 0 ? 0 : showingFrom + posts.length - 1

  const schemaBanner = !jobTableOk
    ? ""
    : undefined

  return (
    <>
      <ScrapedPostsClient
        posts={posts}
        title="Job Matches"
        schemaBanner={schemaBanner}
        pagination={{
          currentPage,
          totalPages,
          showingFrom,
          showingTo,
          totalCount,
        }}
      />
      {appliedPosts.length > 0 && (
        <ScrapedPostsClient
          posts={appliedPosts}
          pagination={{
            currentPage: 1,
            totalPages: 1,
            showingFrom: 1,
            showingTo: appliedPosts.length,
            totalCount: appliedPosts.length,
          }}
          title="Already Applied"
          showAppliedBadge={true}
        />
      )}
    </>
  )
}
