import { prisma } from './prisma'
import { SUBSCRIPTION_PLANS } from './constants/billing'

export interface JobSearchLimitInfo {
  current: number
  limit: number
  remaining: number
  resetAt: string
  canSearch: boolean
  hoursUntilReset: number
  percentageUsed: number
  planName: string
}

/**
 * Manages daily job search limits for /api/jobs/search based on subscription tier.
 *
 * FREE    → 10 searches / day
 * PREMIUM → 25 searches / day
 * PRO     → 50 searches / day (effectively unlimited for most users)
 */
export class JobSearchLimitService {
  /**
   * Return the daily search limit for a user based on their active plan.
   */
  static async getDailySearchLimit(userId: string): Promise<number> {
    try {
      const subscription = await prisma.subscription.findUnique({
        where: { user_id: userId },
        select: { plan_name: true, status: true },
      })

      if (!subscription || subscription.status !== 'active') {
        return SUBSCRIPTION_PLANS.FREE.features.dailyJobMatches
      }

      switch (subscription.plan_name) {
        case 'premium':
        case 'premium_basic':
        case 'pro_monthly':
          return SUBSCRIPTION_PLANS.PREMIUM.features.dailyJobMatches
        case 'pro':
        case 'premium_pro':
        case 'pro_yearly':
          return SUBSCRIPTION_PLANS.PRO.features.dailyJobMatches
        default:
          return SUBSCRIPTION_PLANS.FREE.features.dailyJobMatches
      }
    } catch {
      return SUBSCRIPTION_PLANS.FREE.features.dailyJobMatches
    }
  }

  /**
   * Get the active plan name label for display.
   */
  static async getPlanName(userId: string): Promise<string> {
    try {
      const subscription = await prisma.subscription.findUnique({
        where: { user_id: userId },
        select: { plan_name: true, status: true },
      })

      if (!subscription || subscription.status !== 'active') return 'Free'

      switch (subscription.plan_name) {
        case 'premium':
        case 'premium_basic':
        case 'pro_monthly':
          return 'Premium'
        case 'pro':
        case 'premium_pro':
        case 'pro_yearly':
          return 'Pro'
        default:
          return 'Free'
      }
    } catch {
      return 'Free'
    }
  }

  /**
   * Calculate midnight IST as a UTC Date (next reset point).
   */
  static calculateResetTime(): Date {
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000
    const now = new Date()
    const nowIST = new Date(now.getTime() + IST_OFFSET_MS)
    const year = nowIST.getUTCFullYear()
    const month = nowIST.getUTCMonth()
    const day = nowIST.getUTCDate()
    const tomorrowMidnightIST = new Date(Date.UTC(year, month, day + 1, 0, 0, 0, 0))
    return new Date(tomorrowMidnightIST.getTime() - IST_OFFSET_MS)
  }

  /**
   * Reset the daily counter if the reset window has passed.
   * Returns true if the counter was reset.
   */
  static async resetIfNeeded(userId: string): Promise<boolean> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: { daily_searches_reset_at: true },
      })

      if (!user) return false

      const now = new Date()
      const resetAt = user.daily_searches_reset_at

      if (!resetAt || now >= resetAt) {
        const nextResetTime = this.calculateResetTime()
        await prisma.user.update({
          where: { id: userId },
          data: {
            daily_searches_count: 0,
            daily_searches_reset_at: nextResetTime,
          },
        })
        return true
      }

      return false
    } catch {
      return false
    }
  }

  /**
   * Check if the user can perform another search.
   * Does NOT increment the counter — call `increment()` separately after a
   * successful search.
   */
  static async canSearch(userId: string): Promise<{ allowed: boolean; info: JobSearchLimitInfo }> {
    await this.resetIfNeeded(userId)

    const [user, dailyLimit, planName] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { daily_searches_count: true, daily_searches_reset_at: true },
      }),
      this.getDailySearchLimit(userId),
      this.getPlanName(userId),
    ])

    if (!user) {
      const resetAt = this.calculateResetTime().toISOString()
      return {
        allowed: false,
        info: {
          current: 0,
          limit: dailyLimit,
          remaining: 0,
          resetAt,
          canSearch: false,
          hoursUntilReset: 24,
          percentageUsed: 0,
          planName,
        },
      }
    }

    const current = user.daily_searches_count ?? 0
    const resetAt = user.daily_searches_reset_at ?? this.calculateResetTime()
    const now = new Date()
    const hoursUntilReset =
      Math.max(0, (resetAt.getTime() - now.getTime()) / (1000 * 60 * 60))
    const remaining = Math.max(0, dailyLimit - current)
    const percentageUsed = Math.min(100, Math.round((current / dailyLimit) * 100))
    const allowed = current < dailyLimit

    return {
      allowed,
      info: {
        current,
        limit: dailyLimit,
        remaining,
        resetAt: resetAt.toISOString(),
        canSearch: allowed,
        hoursUntilReset: Math.round(hoursUntilReset * 10) / 10,
        percentageUsed,
        planName,
      },
    }
  }

  /**
   * Increment the daily search counter by 1.
   * Call this only when a search request succeeds (offset === 0).
   */
  static async increment(userId: string): Promise<void> {
    await this.resetIfNeeded(userId)
    await prisma.user.update({
      where: { id: userId },
      data: { daily_searches_count: { increment: 1 } },
    })
  }

  /**
   * Convenience: check, gate, and increment in one call.
   * Returns the limit info. If `allowed` is false the caller should return 429.
   */
  static async checkAndIncrement(
    userId: string
  ): Promise<{ allowed: boolean; info: JobSearchLimitInfo }> {
    const result = await this.canSearch(userId)
    if (result.allowed) {
      await this.increment(userId)
    }
    return result
  }

  /**
   * Get the full limit info without modifying any counters (for status endpoints).
   */
  static async getLimitInfo(userId: string): Promise<JobSearchLimitInfo> {
    const { info } = await this.canSearch(userId)
    return info
  }
}
