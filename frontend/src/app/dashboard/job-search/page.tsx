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
      preferred_job_titles: true,
      experience_level: true,
      date_posted_preference: true,
    },
  })

  // Combine preferred_job_titles and skills as multi-keyword query
  const allKeywords = [
    ...(user?.preferred_job_titles ?? []),
    ...(user?.skills ?? []),
  ]
    .slice(0, 5)
    .map((k) => k.trim())
    .filter(Boolean)

  const jobKeyword = allKeywords.join(", ")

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