import { getServerSession } from "next-auth/next"
import { authOptions } from "@/lib/auth"
import { redirect } from "next/navigation"
import { prisma } from "@/lib/prisma"
import { JobSearchClient } from "@/components/dashboard/JobSearchClient"

type JobSearchPageProps = {
  searchParams: Promise<{ from?: string }>
}

export default async function JobSearchPage({ searchParams }: JobSearchPageProps) {
  const session = await getServerSession(authOptions)
  const userId = (session?.user as any)?.id

  if (!userId) {
    return <div>Please sign in.</div>
  }

  const sp = await searchParams
  const fromOnboarding = sp?.from === "onboarding"

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      skills: true,
      experience_level: true,
      date_posted_preference: true,
    },
  })

  const rawKeywords = user?.skills?.slice(0, 5).join(", ") || ""
const jobKeyword = rawKeywords
  if (!jobKeyword) {
    redirect("/onboarding")
  }

  const preferences = {
    jobKeyword,
    experienceLevel: user?.experience_level || "1-3",
    datePosted: user?.date_posted_preference || "any",
  }

  return (
    <JobSearchClient preferences={preferences} fromOnboarding={fromOnboarding} />
  )
}
