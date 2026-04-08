import { pipeline } from "@xenova/transformers"

/** Local model — no OpenAI; same vectors for jobs, user profiles, and search queries. */
const LOCAL_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2"

export const JOB_EMBEDDING_DIMENSIONS = 384

/** Lazy-loaded @xenova pipeline (avoid heavy types in tsc). */
let embedderPromise: Promise<unknown> | null = null

async function getEmbedder(): Promise<
  (text: string, opts: { pooling: string; normalize: boolean }) => Promise<{ data: Float32Array }>
> {
  if (!embedderPromise) {
    embedderPromise = pipeline("feature-extraction", LOCAL_EMBEDDING_MODEL, {
      quantized: true,
    })
  }
  return (await embedderPromise) as (text: string, opts: { pooling: string; normalize: boolean }) => Promise<{
    data: Float32Array
  }>
}

function tensorToVector(result: { data: Float32Array | number[] }): number[] {
  const data = result.data
  const arr = data instanceof Float32Array ? Array.from(data) : [...data]
  if (arr.length !== JOB_EMBEDDING_DIMENSIONS) {
    throw new Error(
      `[Embeddings] Expected ${JOB_EMBEDDING_DIMENSIONS} dimensions, got ${arr.length}`
    )
  }
  return arr
}

export class EmbeddingsService {
  private static readonly MAX_CHARS = 8000 * 4

  /**
   * Create embeddings for job text (local model, runs on CPU).
   */
  static async createJobEmbedding(jobText: string): Promise<number[]> {
    try {
      const processedText = this.prepareJobText(jobText)
      const extract = await getEmbedder()
      const result = await extract(processedText, { pooling: "mean", normalize: true })
      return tensorToVector(result)
    } catch (error) {
      console.error("Error creating job embedding:", error)
      throw new Error("Failed to create job embedding")
    }
  }

  /**
   * Create embeddings for user profile
   */
  static async createUserProfileEmbedding(userProfile: {
    skills: string[]
    experience: string
    currentRole?: string
    preferredJobTitles?: string[]
  }): Promise<number[]> {
    try {
      const processedText = this.prepareUserProfileText(userProfile)
      const extract = await getEmbedder()
      const result = await extract(processedText, { pooling: "mean", normalize: true })
      return tensorToVector(result)
    } catch (error) {
      console.error("Error creating user profile embedding:", error)
      throw new Error("Failed to create user profile embedding")
    }
  }

  static calculateSimilarity(embedding1: number[], embedding2: number[]): number {
    if (embedding1.length !== embedding2.length) {
      throw new Error("Embedding vectors must have the same length")
    }

    let dotProduct = 0
    let magnitude1 = 0
    let magnitude2 = 0

    for (let i = 0; i < embedding1.length; i++) {
      dotProduct += embedding1[i] * embedding2[i]
      magnitude1 += embedding1[i] * embedding1[i]
      magnitude2 += embedding2[i] * embedding2[i]
    }

    magnitude1 = Math.sqrt(magnitude1)
    magnitude2 = Math.sqrt(magnitude2)

    if (magnitude1 === 0 || magnitude2 === 0) {
      return 0
    }

    return dotProduct / (magnitude1 * magnitude2)
  }

  private static prepareJobText(jobText: string): string {
    let processed = jobText.replace(/\s+/g, " ").trim()
    if (processed.length > this.MAX_CHARS) {
      processed = processed.substring(0, this.MAX_CHARS) + "..."
    }
    return processed
  }

  private static prepareUserProfileText(profile: {
    skills: string[]
    experience: string
    currentRole?: string
    preferredJobTitles?: string[]
  }): string {
    const parts: string[] = []

    if (profile.currentRole) {
      parts.push(`Current role: ${profile.currentRole}`)
    }
    if (profile.skills.length > 0) {
      parts.push(`Skills: ${profile.skills.join(", ")}`)
    }
    if (profile.experience) {
      parts.push(`Experience: ${profile.experience}`)
    }
    if (profile.preferredJobTitles && profile.preferredJobTitles.length > 0) {
      parts.push(`Looking for: ${profile.preferredJobTitles.join(", ")}`)
    }

    return this.prepareJobText(parts.join(". "))
  }

  /**
   * Batch create embeddings (sequential — avoids high memory use on large batches).
   */
  static async createBatchEmbeddings(texts: string[]): Promise<number[][]> {
    try {
      const extract = await getEmbedder()
      const processedTexts = texts.map((text) => this.prepareJobText(text))
      const vectors: number[][] = []
      for (const text of processedTexts) {
        const result = await extract(text, { pooling: "mean", normalize: true })
        vectors.push(tensorToVector(result))
      }
      return vectors
    } catch (error) {
      console.error("Error creating batch embeddings:", error)
      throw new Error("Failed to create batch embeddings")
    }
  }
}
