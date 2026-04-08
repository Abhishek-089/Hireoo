import { Prisma } from "@prisma/client"
import type { PrismaClient } from "@prisma/client"

/**
 * Prisma maps model `Job` → PostgreSQL quoted table `"Job"`.
 * When the table is missing (empty DB, wrong DATABASE_URL, migrations not applied),
 * every `prisma.job.*` and nested `include: { job: true }` throws P2021 and spams logs.
 */
let cached: boolean | undefined

export function resetJobTableAvailabilityCache(): void {
  cached = undefined
}

export async function isPublicJobTablePresent(client: PrismaClient): Promise<boolean> {
  if (cached !== undefined) return cached
  try {
    const rows = await client.$queryRaw<[{ present: boolean }]>(
      Prisma.sql`
        SELECT EXISTS (
          SELECT 1
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = 'Job'
            AND c.relkind = 'r'
        ) AS present
      `
    )
    cached = Boolean(rows[0]?.present)
  } catch {
    cached = false
  }
  return cached
}
