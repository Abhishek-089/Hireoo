"use client"

import { useState, useEffect, useCallback, useRef } from "react"
import { useRouter } from "next/navigation"
import {
  MapPin, Briefcase, ExternalLink, Clock, Building2,
  ChevronDown, ChevronUp, Sparkles, Search, RefreshCw,
  Zap, Crown, AlertTriangle, Lock, CheckCircle2,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"

interface Job {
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
  posted_date: string | null
  scraped_at: string | null
}

interface LimitInfo {
  current: number
  limit: number
  remaining: number
  resetAt: string
  canSearch: boolean
  hoursUntilReset: number
  percentageUsed: number
  planName: string
}

interface StreamBatch {
  jobs: Job[]
  total: number
  limit: number
  offset: number
  query: string
  searchMode: "keyword" | "semantic" | "hybrid"
  variants?: string[]
  limitInfo?: LimitInfo
}

interface UserPreferences {
  jobKeyword: string
  experienceLevel: string
  datePosted: string
}

// ── Search phases shown in loading animation ───────────────────────────────────
const SEARCH_PHASES = [
  "Scanning job database...",
  "Expanding search variants...",
  "Running parallel searches...",
  "Matching with AI...",
  "Ranking results...",
]

const EXPERIENCE_LABELS: Record<string, string> = {
  "0-1": "Entry Level",
  "1-3": "Junior",
  "3-5": "Mid-Level",
  "5-10": "Senior",
  "10+": "Lead/Architect",
}

// ── localStorage cache helpers ────────────────────────────────────────────────
const CACHE_VERSION = "v2"

function cacheKey(keyword: string, experienceLevel: string): string {
  return `job_search_cache_${CACHE_VERSION}_${keyword}_${experienceLevel}`
}

function loadCachedResults(keyword: string, experienceLevel: string): StreamBatch | null {
  try {
    const raw = localStorage.getItem(cacheKey(keyword, experienceLevel))
    if (!raw) return null
    const parsed = JSON.parse(raw) as { result: StreamBatch; savedAt: number }
    if (Date.now() - parsed.savedAt > 24 * 60 * 60 * 1000) {
      localStorage.removeItem(cacheKey(keyword, experienceLevel))
      return null
    }
    return parsed.result
  } catch {
    return null
  }
}

function saveCachedResults(keyword: string, experienceLevel: string, result: StreamBatch): void {
  try {
    localStorage.setItem(
      cacheKey(keyword, experienceLevel),
      JSON.stringify({ result, savedAt: Date.now() })
    )
  } catch {
    // ignore
  }
}

// ── Search quota badge ────────────────────────────────────────────────────────
function SearchQuotaBadge({ info }: { info: LimitInfo }) {
  const isUnlimited = info.limit >= 50 && info.planName !== "Free"
  const isFree = info.planName === "Free"
  const pct = info.percentageUsed
  const nearLimit = pct >= 80
  const atLimit = !info.canSearch

  if (isUnlimited) {
    return (
      <div className="flex items-center gap-1.5 text-xs text-emerald-600 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-full">
        <Crown className="w-3.5 h-3.5" />
        <span className="font-medium">{info.planName} — Unlimited</span>
      </div>
    )
  }

  return (
    <div
      className={`flex items-center gap-2 text-xs px-2.5 py-1 rounded-full border ${atLimit
        ? "bg-red-50 border-red-200 text-red-700"
        : nearLimit
          ? "bg-amber-50 border-amber-200 text-amber-700"
          : "bg-blue-50 border-blue-200 text-blue-700"
        }`}
    >
      {atLimit ? (
        <Lock className="w-3.5 h-3.5 shrink-0" />
      ) : nearLimit ? (
        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
      ) : (
        <Search className="w-3.5 h-3.5 shrink-0" />
      )}
      <span className="font-medium">
        {info.current}/{info.limit} searches today
      </span>
      {isFree && !atLimit && <span className="text-gray-400">·</span>}
      {isFree && !atLimit && (
        <a
          href="/dashboard/billing"
          className="underline underline-offset-2 font-medium text-indigo-600 hover:text-indigo-800"
        >
          Upgrade
        </a>
      )}
    </div>
  )
}

// ── Limit exceeded wall ───────────────────────────────────────────────────────
function LimitExceededWall({ info }: { info: LimitInfo }) {
  const hours = info.hoursUntilReset
  const resetLabel =
    hours < 1 ? `${Math.round(hours * 60)} minutes` : `${Math.round(hours)} hours`

  return (
    <div className="min-h-[60vh] flex items-center justify-center">
      <div className="max-w-md mx-auto text-center space-y-6 p-6">
        <div className="mx-auto w-20 h-20 rounded-full bg-amber-50 border-2 border-amber-200 flex items-center justify-center">
          <Lock className="w-9 h-9 text-amber-500" />
        </div>
        <div className="space-y-2">
          <h2 className="text-2xl font-bold text-gray-900">Daily Limit Reached</h2>
          <p className="text-gray-500 text-sm leading-relaxed">
            You&apos;ve used all <strong>{info.limit} free searches</strong> for today.
            Your quota resets in <strong>{resetLabel}</strong>.
          </p>
        </div>
        <div className="grid grid-cols-3 gap-3 text-xs text-center">
          <div className="bg-gray-50 border border-gray-200 rounded-xl p-3 space-y-1">
            <Zap className="w-4 h-4 mx-auto text-gray-400" />
            <p className="font-semibold text-gray-700">Free</p>
            <p className="text-gray-500">10 / day</p>
          </div>
          <div className="bg-indigo-50 border-2 border-indigo-300 rounded-xl p-3 space-y-1">
            <Sparkles className="w-4 h-4 mx-auto text-indigo-500" />
            <p className="font-semibold text-indigo-700">Premium</p>
            <p className="text-indigo-600">25 / day</p>
          </div>
          <div className="bg-purple-50 border-2 border-purple-300 rounded-xl p-3 space-y-1">
            <Crown className="w-4 h-4 mx-auto text-purple-500" />
            <p className="font-semibold text-purple-700">Pro</p>
            <p className="text-purple-600">50 / day</p>
          </div>
        </div>
        <div className="space-y-3">
          <a href="/dashboard/billing">
            <Button className="w-full bg-indigo-600 hover:bg-indigo-700 text-white gap-2">
              <Crown className="w-4 h-4" />
              Upgrade to get more searches
            </Button>
          </a>
          <p className="text-xs text-gray-400">Starting at ₹149/month · Cancel anytime</p>
        </div>
      </div>
    </div>
  )
}

// ── Search phase indicator pill ────────────────────────────────────────────────
function SearchPhasePill({
  phase,
}: {
  phase: "idle" | "keyword" | "semantic" | "done"
}) {
  if (phase === "idle" || phase === "done") return null

  return (
    <div
      className={`inline-flex items-center gap-1.5 text-xs px-2.5 py-1 rounded-full border animate-pulse ${phase === "keyword"
        ? "bg-blue-50 border-blue-200 text-blue-600"
        : "bg-purple-50 border-purple-200 text-purple-600"
        }`}
    >
      {phase === "keyword" ? (
        <Search className="w-3 h-3" />
      ) : (
        <Sparkles className="w-3 h-3" />
      )}
      {phase === "keyword" ? "Keyword search…" : "AI matching…"}
    </div>
  )
}

// ── Main component ────────────────────────────────────────────────────────────

export function JobSearchClient({
  preferences,
  fromOnboarding = false,
}: {
  preferences: UserPreferences
  fromOnboarding?: boolean
}) {
  const router = useRouter()
  const fromOnboardingRef = useRef(fromOnboarding)
  fromOnboardingRef.current = fromOnboarding
  const onboardingRedirectedRef = useRef(false)

  const [results, setResults] = useState<StreamBatch | null>(() =>
    fromOnboarding ? null : loadCachedResults(preferences.jobKeyword, preferences.experienceLevel)
  )
  const [limitInfo, setLimitInfo] = useState<LimitInfo | null>(null)
  const [limitExceeded, setLimitExceeded] = useState(false)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [searchPhase, setSearchPhase] = useState(0)
  const [streamPhase, setStreamPhase] = useState<"idle" | "keyword" | "semantic" | "done">("idle")
  const [showResults, setShowResults] = useState(
    () =>
      !fromOnboarding &&
      loadCachedResults(preferences.jobKeyword, preferences.experienceLevel) !== null
  )
  const [expandedJob, setExpandedJob] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [searchMode, setSearchMode] = useState<string | null>(null)
  const [variants, setVariants] = useState<string[]>([])
  const [aiUpdated, setAiUpdated] = useState(false)

  const esRef = useRef<EventSource | null>(null)

  const redirectToJobMatchesIfOnboarding = useCallback(() => {
    if (!fromOnboardingRef.current || onboardingRedirectedRef.current) return
    onboardingRedirectedRef.current = true
    router.replace("/dashboard/job-matches")
  }, [router])

  const [searchInput, setSearchInput] = useState(preferences.jobKeyword)
  const [activeKeyword, setActiveKeyword] = useState(preferences.jobKeyword)

  // ── Build SSE URL ─────────────────────────────────────────────────────────
  const buildStreamUrl = useCallback(
    (offset = 0) => {
      const params = new URLSearchParams({
        q: activeKeyword,
        limit: "20",
        offset: offset.toString(),
      })
      if (preferences.experienceLevel) params.set("experience_level", preferences.experienceLevel)
      return `/api/jobs/search-stream?${params}`
    },
    [activeKeyword, preferences.experienceLevel]
  )

  // ── Core SSE search ───────────────────────────────────────────────────────
  const streamSearch = useCallback(
    (offset = 0, isRefresh = false) => {
      // Close any existing connection
      if (esRef.current) {
        esRef.current.close()
        esRef.current = null
      }

      setError(null)
      setAiUpdated(false)
      setStreamPhase("keyword")

      return new Promise<void>((resolve) => {
        const es = new EventSource(buildStreamUrl(offset))
        esRef.current = es

        es.onmessage = (event) => {
          try {
            const msg = JSON.parse(event.data)

            if (msg.type === "error") {
              if (msg.message === "Daily search limit reached") {
                if (msg.limitInfo) {
                  setLimitInfo(msg.limitInfo)
                  setLimitExceeded(true)
                } else if (msg.limitInfo) {
                  setLimitInfo(msg.limitInfo)
                  setLimitExceeded(true)
                }
              } else {
                setError(msg.message || "Search failed")
                redirectToJobMatchesIfOnboarding()
              }
              es.close()
              resolve()
              return
            }

            if (msg.type === "status") {
              setStreamPhase(msg.phase as "keyword" | "semantic")
              return
            }

            if (msg.type === "results") {
              const batch = msg as StreamBatch & { batch: number; newJobs?: Job[] }

              if (batch.limitInfo) {
                setLimitInfo(batch.limitInfo)
                setLimitExceeded(false)
              }

              if (batch.batch === 1) {
                // First batch — keyword results — show immediately
                if (offset === 0) {
                  setResults(batch)
                  saveCachedResults(
                    preferences.jobKeyword,
                    preferences.experienceLevel,
                    batch
                  )
                } else {
                  setResults((prev) => {
                    const merged = prev
                      ? { ...batch, jobs: [...prev.jobs, ...batch.jobs] }
                      : batch
                    return merged
                  })
                }
                if (batch.variants) setVariants(batch.variants)
                setSearchMode(batch.searchMode)

                if (isRefresh) {
                  setRefreshing(false)
                } else {
                  setLoading(false)
                  setShowResults(true)
                }
              }

              if (batch.batch === 2 && batch.jobs.length > 0) {
                // AI-enhanced second batch — replace results with merged set
                if (offset === 0) {
                  setResults(batch)
                  saveCachedResults(
                    preferences.jobKeyword,
                    preferences.experienceLevel,
                    batch
                  )
                } else {
                  setResults((prev) => {
                    if (!prev) return batch
                    const existingIds = new Set(prev.jobs.map((j) => j.id))
                    const newJobs = batch.jobs.filter((j) => !existingIds.has(j.id))
                    return { ...batch, jobs: [...prev.jobs, ...newJobs] }
                  })
                }
                setSearchMode(batch.searchMode)
                setAiUpdated(true)
              }

              return
            }

            if (msg.type === "done") {
              setStreamPhase("done")
              es.close()
              if (!fromOnboardingRef.current) {
                // non-onboarding: nothing extra
              }
              resolve()
            }
          } catch {
            // malformed chunk — ignore
          }
        }

        es.onerror = () => {
          setStreamPhase("done")
          setError("Connection lost. Please try again.")
          es.close()
          resolve()
        }
      })
    },
    [buildStreamUrl, preferences, redirectToJobMatchesIfOnboarding]
  )

  // ── Fetch limit info on mount (without consuming quota) ───────────────────
  useEffect(() => {
    fetch("/api/jobs/search-limit")
      .then((r) => (r.ok ? r.json() : null))
      .then((data: LimitInfo | null) => {
        if (data) {
          setLimitInfo(data)
          if (!data.canSearch) {
            if (fromOnboarding) {
              redirectToJobMatchesIfOnboarding()
            } else {
              setLimitExceeded(true)
            }
          }
        }
      })
      .catch(() => { })
  }, [fromOnboarding, redirectToJobMatchesIfOnboarding])

  // ── Initial search on mount / preference change ───────────────────────────
  useEffect(() => {
    let mounted = true
    let phaseTimer: NodeJS.Timeout

    const hasCachedData =
      !fromOnboarding &&
      loadCachedResults(activeKeyword, preferences.experienceLevel) !== null

    const run = async () => {
      if (hasCachedData) {
        setRefreshing(true)
        await streamSearch(0, true)
        if (mounted) setRefreshing(false)
        return
      }

      setLoading(true)
      setShowResults(false)
      setSearchPhase(0)

      phaseTimer = setInterval(() => {
        if (mounted) setSearchPhase((p) => Math.min(p + 1, SEARCH_PHASES.length - 1))
      }, 700)

      await streamSearch(0, false)

      if (mounted) {
        clearInterval(phaseTimer)
        if (!fromOnboarding) {
          setLoading(false)
          setTimeout(() => {
            if (mounted) setShowResults(true)
          }, 200)
        }
      }
    }

    run()

    return () => {
      mounted = false
      clearInterval(phaseTimer)
      if (esRef.current) {
        esRef.current.close()
        esRef.current = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeKeyword, preferences.experienceLevel, fromOnboarding])

  const handleLoadMore = () => {
    if (results) streamSearch(results.offset + results.limit)
  }

  const handleRefresh = () => {
    setRefreshing(true)
    streamSearch(0, true).then(() => setRefreshing(false))
  }

  const formatDate = (dateStr: string | null) => {
    if (!dateStr) return "Recently"
    const date = new Date(dateStr)
    const now = new Date()
    const diffDays = Math.floor((now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24))
    if (diffDays === 0) return "Today"
    if (diffDays === 1) return "Yesterday"
    if (diffDays < 7) return `${diffDays} days ago`
    if (diffDays < 30) return `${Math.floor(diffDays / 7)} weeks ago`
    return date.toLocaleDateString()
  }

  // ── Loading animation ──────────────────────────────────────────────────────
  if (loading && !limitExceeded) {
    return (
      <div className="min-h-[70vh] flex items-center justify-center">
        <div className="text-center space-y-8 max-w-md mx-auto animate-in fade-in duration-500">
          <div className="relative mx-auto w-24 h-24">
            <div className="absolute inset-0 rounded-full bg-blue-100 animate-ping opacity-30" />
            <div className="absolute inset-2 rounded-full bg-blue-50 animate-pulse" />
            <div className="relative flex items-center justify-center w-24 h-24 rounded-full bg-gradient-to-br from-blue-500 to-indigo-600 shadow-xl shadow-blue-500/30">
              <Search className="w-10 h-10 text-white animate-pulse" />
            </div>
          </div>

          <div className="space-y-3">
            <h2 className="text-2xl font-bold text-gray-900">Finding Your Perfect Jobs</h2>
            <div className="h-6">
              <p
                key={searchPhase}
                className="text-gray-500 animate-in fade-in slide-in-from-bottom-2 duration-300"
              >
                {SEARCH_PHASES[searchPhase]}
              </p>
            </div>
          </div>

          <div className="flex justify-center gap-2">
            {SEARCH_PHASES.map((_, i) => (
              <div
                key={i}
                className={`h-2 rounded-full transition-all duration-500 ${i <= searchPhase ? "w-8 bg-blue-500" : "w-2 bg-gray-200"
                  }`}
              />
            ))}
          </div>

          <div className="flex items-center justify-center gap-2 text-sm text-gray-400">
            <Sparkles className="w-4 h-4" />
            <span>
              Searching for{" "}
              <span className="font-medium text-gray-600">
                &quot;{preferences.jobKeyword}&quot;
              </span>
              {preferences.experienceLevel && (
                <> · {EXPERIENCE_LABELS[preferences.experienceLevel] || preferences.experienceLevel}</>
              )}
            </span>
          </div>
        </div>
      </div>
    )
  }

  // ── Rate limit exceeded wall ───────────────────────────────────────────────
  if (limitExceeded && limitInfo) return <LimitExceededWall info={limitInfo} />

  // ── Results view ───────────────────────────────────────────────────────────
  return (
    <div
      className={`space-y-6 ${showResults ? "animate-in fade-in slide-in-from-bottom-4 duration-500" : "opacity-0"
        }`}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">Job Results</h1>
          <div className="mt-2 flex flex-wrap items-center gap-3 text-sm text-gray-500">

            <div className="flex items-center gap-2">
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && searchInput.trim()) {
                    setActiveKeyword(searchInput.trim())
                  }
                }}
                placeholder="e.g. React Developer, Frontend, Full Stack"
                className="text-sm border border-gray-200 rounded-lg px-3 py-1.5 w-72 focus:outline-none focus:ring-2 focus:ring-indigo-300"
              />
              <Button
                size="sm"
                onClick={() => {
                  if (searchInput.trim()) setActiveKeyword(searchInput.trim())
                }}
                disabled={loading || refreshing}
              >
                <Search className="w-4 h-4" />
              </Button>
            </div>
            {preferences.experienceLevel && (
              <Badge variant="secondary" className="text-xs">
                {EXPERIENCE_LABELS[preferences.experienceLevel] || preferences.experienceLevel}
              </Badge>
            )}
            {results && (
              <span className="text-gray-400">· {results.total} jobs found</span>
            )}
            {refreshing && (
              <span className="flex items-center gap-1 text-blue-500 text-xs">
                <RefreshCw className="w-3 h-3 animate-spin" />
                Updating…
              </span>
            )}

            {/* Live search phase indicator */}
            <SearchPhasePill phase={streamPhase} />

            {/* AI-updated confirmation */}
            {aiUpdated && streamPhase === "done" && (
              <span className="flex items-center gap-1 text-emerald-600 text-xs animate-in fade-in duration-300">
                <CheckCircle2 className="w-3 h-3" />
                AI-ranked
              </span>
            )}
          </div>

          {/* Search variants pill row */}
          {variants.length > 1 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              <span className="text-xs text-gray-400 self-center">Also searched:</span>
              {variants.slice(1).map((v) => (
                <span
                  key={v}
                  className="text-xs bg-gray-100 text-gray-600 px-2 py-0.5 rounded-full"
                >
                  {v}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {limitInfo && <SearchQuotaBadge info={limitInfo} />}
          <Button
            variant="outline"
            size="sm"
            onClick={handleRefresh}
            disabled={refreshing || !limitInfo?.canSearch}
            className="gap-2"
          >
            <RefreshCw className={`w-4 h-4 ${refreshing ? "animate-spin" : ""}`} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Search mode badge */}
      {searchMode && (
        <div className="flex items-center gap-2">
          <Badge
            variant="outline"
            className={`text-xs ${searchMode === "hybrid"
              ? "border-purple-200 text-purple-700 bg-purple-50"
              : searchMode === "semantic"
                ? "border-blue-200 text-blue-700 bg-blue-50"
                : "border-gray-200 text-gray-600"
              }`}
          >
            {searchMode === "hybrid"
              ? "⚡ Hybrid search"
              : searchMode === "semantic"
                ? "✨ AI semantic"
                : "🔍 Keyword search"}
          </Badge>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg text-sm">
          {error}
        </div>
      )}

      {/* Results */}
      {results && results.jobs.length === 0 ? (
        <Card>
          <CardContent className="py-16 text-center">
            <Briefcase className="h-12 w-12 text-gray-300 mx-auto mb-4" />
            <h3 className="text-lg font-medium text-gray-900 mb-2">No jobs found yet</h3>
            <p className="text-gray-500 mb-6 max-w-md mx-auto">
              We&apos;re continuously scraping LinkedIn for new postings matching
              &quot;{preferences.jobKeyword}&quot;. Check back soon or update your preferences.
            </p>
            <Button variant="outline" onClick={() => (window.location.href = "/onboarding")}>
              Update Preferences
            </Button>
          </CardContent>
        </Card>
      ) : results ? (
        <div className="space-y-3">
          {results.jobs.map((job) => (
            <Card
              key={job.id}
              className="hover:shadow-md transition-shadow cursor-pointer"
              onClick={() => setExpandedJob(expandedJob === job.id ? null : job.id)}
            >
              <CardContent className="py-4">
                <div className="flex items-start justify-between">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <h3 className="text-base font-semibold text-gray-900 truncate">
                        {job.title || "Untitled Position"}
                      </h3>
                      {job.job_type && (
                        <Badge variant="secondary" className="text-xs shrink-0">
                          {job.job_type}
                        </Badge>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-3 text-sm text-gray-500 mb-2">
                      {job.company && (
                        <span className="flex items-center gap-1">
                          <Building2 className="h-3.5 w-3.5" />
                          {job.company}
                        </span>
                      )}
                      {job.location && (
                        <span className="flex items-center gap-1">
                          <MapPin className="h-3.5 w-3.5" />
                          {job.location}
                        </span>
                      )}
                      <span className="flex items-center gap-1">
                        <Clock className="h-3.5 w-3.5" />
                        {formatDate(job.posted_date)}
                      </span>
                      {job.salary_range && (
                        <Badge variant="outline" className="text-xs">
                          {job.salary_range}
                        </Badge>
                      )}
                    </div>

                    {job.skills && job.skills.length > 0 && (
                      <div className="flex flex-wrap gap-1 mb-2">
                        {job.skills.slice(0, 6).map((skill, i) => (
                          <Badge
                            key={i}
                            variant="outline"
                            className="text-xs bg-blue-50 text-blue-700 border-blue-200"
                          >
                            {skill}
                          </Badge>
                        ))}
                        {job.skills.length > 6 && (
                          <Badge variant="outline" className="text-xs">
                            +{job.skills.length - 6} more
                          </Badge>
                        )}
                      </div>
                    )}

                    {expandedJob === job.id && (
                      <div className="mt-3 pt-3 border-t border-gray-100">
                        {job.description && (
                          <p className="text-sm text-gray-600 whitespace-pre-line mb-3">
                            {job.description}
                          </p>
                        )}
                        {job.experience_level && (
                          <p className="text-xs text-gray-500 mb-2">
                            Experience: {job.experience_level}
                          </p>
                        )}
                        <div className="flex gap-2 mt-3">
                          {job.source_url && (
                            <a
                              href={job.source_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <Button variant="outline" size="sm">
                                <ExternalLink className="h-3 w-3 mr-1" />
                                View on LinkedIn
                              </Button>
                            </a>
                          )}
                          {job.application_url && job.application_url !== job.source_url && (
                            <a
                              href={job.application_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <Button size="sm">Apply</Button>
                            </a>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="ml-3 shrink-0">
                    {expandedJob === job.id ? (
                      <ChevronUp className="h-5 w-5 text-gray-400" />
                    ) : (
                      <ChevronDown className="h-5 w-5 text-gray-400" />
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>
          ))}

          {results.jobs.length < results.total && (
            <div className="text-center pt-2">
              <Button variant="outline" onClick={handleLoadMore}>
                Load More
              </Button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
