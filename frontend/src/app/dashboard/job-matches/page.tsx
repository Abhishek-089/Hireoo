import { Suspense } from "react"
import { after } from "next/server"
import { ScrapedPosts } from "@/components/dashboard/ScrapedPosts"
import { Briefcase, Send, TrendingUp, Star } from "lucide-react"

import { getServerSession } from "next-auth/next"
import { authOptions } from "@/lib/auth"
import { prisma } from "@/lib/prisma"
import { ScrapedPostMatchingService } from "@/lib/scraped-post-matching"
import { getScrapedApplicationMailStats } from "@/lib/dashboard-email-stats"

type JobMatchesPageProps = {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}

async function getJobMatchStats(userId: string) {
  try {
    const allTimeShownFilter = {
      user_id: userId,
      shown_to_user: true,
      scrapedPost: { text: { contains: '@' } },
    }

    const [totalMatches, totalApplied, avgMatchScoreResult, mailStats] = await Promise.all([
      prisma.scrapedPostMatch.count({
        where: {
          ...allTimeShownFilter,
          applied: false,
          scrapedPost: {
            text: { contains: '@' },
            applications: { none: { user_id: userId } }
          }
        }
      }),
      prisma.scrapedPostMatch.count({
        where: {
          ...allTimeShownFilter,
          OR: [
            { applied: true },
            { scrapedPost: { applications: { some: { user_id: userId } } } }
          ]
        }
      }),
      prisma.scrapedPostMatch.aggregate({
        where: allTimeShownFilter,
        _avg: { match_score: true }
      }),
      getScrapedApplicationMailStats(userId),
    ])

    const applicationsSent = mailStats.applicationsWithGmail
    const repliesReceived = mailStats.applicationsWithHumanReply
    const responseRate = applicationsSent > 0
      ? Math.round((repliesReceived / applicationsSent) * 100)
      : 0

    const avgScore = avgMatchScoreResult._avg.match_score
      ? Math.round(avgMatchScoreResult._avg.match_score)
      : 0

    return { totalMatches, totalApplied, responseRate, avgScore }
  } catch (error) {
    console.error("Error fetching job match stats:", error)
    return { totalMatches: 0, totalApplied: 0, responseRate: 0, avgScore: 0 }
  }
}

function StatCardsSkeleton() {
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {Array.from({ length: 4 }).map((_, i) => (
        <div
          key={i}
          className="rounded-2xl border border-gray-100 bg-gray-50/80 p-5 animate-pulse"
        >
          <div className="h-10 w-10 rounded-xl bg-gray-200 mb-3" />
          <div className="h-8 w-16 bg-gray-200 rounded mb-2" />
          <div className="h-4 w-28 bg-gray-200 rounded" />
        </div>
      ))}
    </div>
  )
}

function PostsSectionSkeleton() {
  return (
    <div className="space-y-3 rounded-2xl border border-gray-100 bg-white p-4 animate-pulse">
      <div className="h-6 w-40 bg-gray-200 rounded" />
      {Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className="h-24 rounded-xl bg-gray-100" />
      ))}
    </div>
  )
}

async function JobMatchStatCards({ userId }: { userId: string }) {
  const stats = await getJobMatchStats(userId)
  const cards = [
    {
      label: "Open Matches",
      value: stats.totalMatches,
      sub: "Ready to apply",
      icon: Briefcase,
      gradient: "from-indigo-500/15 to-indigo-600/5",
      iconBg: "bg-indigo-500/10",
      iconColor: "text-indigo-600",
      valueColor: "text-indigo-700",
      border: "border-indigo-100",
    },
    {
      label: "Applied",
      value: stats.totalApplied,
      sub: "Applications sent",
      icon: Send,
      gradient: "from-sky-500/15 to-sky-600/5",
      iconBg: "bg-sky-500/10",
      iconColor: "text-sky-600",
      valueColor: "text-sky-700",
      border: "border-sky-100",
    },
    {
      label: "Response Rate",
      value: `${stats.responseRate}%`,
      sub: "From sent emails",
      icon: TrendingUp,
      gradient: "from-emerald-500/15 to-emerald-600/5",
      iconBg: "bg-emerald-500/10",
      iconColor: "text-emerald-600",
      valueColor: "text-emerald-700",
      border: "border-emerald-100",
    },
    {
      label: "Avg. Match Score",
      value: `${stats.avgScore}%`,
      sub: "Across all matches",
      icon: Star,
      gradient: "from-amber-500/15 to-amber-600/5",
      iconBg: "bg-amber-500/10",
      iconColor: "text-amber-600",
      valueColor: "text-amber-700",
      border: "border-amber-100",
    },
  ]
  return (
    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      {cards.map((card) => (
        <div
          key={card.label}
          className={`relative overflow-hidden rounded-2xl bg-gradient-to-br ${card.gradient} border ${card.border} p-5`}
        >
          <div className={`inline-flex p-2.5 rounded-xl ${card.iconBg} mb-3`}>
            <card.icon className={`h-5 w-5 ${card.iconColor}`} />
          </div>
          <div className={`text-3xl font-bold ${card.valueColor} mb-1`}>{card.value}</div>
          <div className="text-sm font-medium text-gray-700">{card.label}</div>
          <div className="text-xs text-gray-400 mt-0.5">{card.sub}</div>
        </div>
      ))}
    </div>
  )
}

export default async function JobMatchesPage({ searchParams }: JobMatchesPageProps) {
  const session = await getServerSession(authOptions)
  const userId = (session?.user as any)?.id
  if (!userId) return <div>Please sign in to view job matches.</div>

  const awaitedSearchParams = await searchParams
  const pageParam = awaitedSearchParams?.page
  const pageStr = Array.isArray(pageParam) ? pageParam[0] : pageParam
  const page = pageStr ? Math.max(1, parseInt(pageStr, 10) || 1) : 1

  const existingCount = await prisma.scrapedPostMatch.count({
    where: { user_id: userId },
  })

  console.log(`[job-matches] userId=${userId} existingMatches=${existingCount}`)

  after(async () => {
    if (existingCount === 0) {
      console.log(`[job-matches] New user detected userId=${userId} — triggering initial match`)
      const poolResult = await ScrapedPostMatchingService.fillFromGlobalPool(userId).catch((e) => {
        console.error(`[job-matches] Pool fill error userId=${userId}:`, e)
        return { found: 0, qualified: 0 }
      })
      console.log(`[job-matches] Pool fill done userId=${userId} found=${poolResult.found} qualified=${poolResult.qualified}`)
    } else {
      ScrapedPostMatchingService.fillFromGlobalPool(userId).catch((e) => {
        console.error(`[job-matches] Pool fill error userId=${userId}:`, e)
      })
    }
  })

  return (
    <div className="space-y-6">

      <div>
        <h1 className="text-2xl font-bold text-gray-900">Matched Jobs</h1>
        <p className="text-sm text-gray-500 mt-1">
          AI-matched opportunities based on your profile and skills.
        </p>
      </div>
      {existingCount === 0 && (
        <div className="flex items-center gap-3 rounded-2xl border border-indigo-100 bg-indigo-50/80 px-5 py-4 text-indigo-700">
          <span className="text-sm font-medium">⏳ Finding your best matches — refresh in a moment to see results.</span>
        </div>
      )}
      <Suspense fallback={<StatCardsSkeleton />}>
        <JobMatchStatCards userId={userId} />
      </Suspense>

      <Suspense fallback={<PostsSectionSkeleton />}>
        <ScrapedPosts userId={userId} page={page} />
      </Suspense>
    </div>
  )
}
