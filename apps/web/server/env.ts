/** Workers Rate Limiting binding: counts per key over the period set in wrangler.jsonc. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  AI: Ai;
  /** The built page and public/data, served by Workers static assets. */
  ASSETS: Fetcher;
  /** Per-IP limits, set in wrangler.jsonc: searches by meaning, all model calls, Oracle model calls on top, and human checks. */
  EMBED_LIMIT: RateLimiter;
  CHAT_LIMIT: RateLimiter;
  ORACLE_LIMIT: RateLimiter;
  SESSION_LIMIT: RateLimiter;
  /** Secrets (`wrangler secret put`; locally in .dev.vars): Turnstile's secret key, and the key that signs session cookies. */
  TURNSTILE_SECRET_KEY: string;
  SESSION_SECRET: string;
}

/** Embedding model. Changing it requires re-running the seed: catalog vectors and query vectors must come from the same model. */
export const EMBEDDING_MODEL = "@cf/baai/bge-small-en-v1.5";
export const EMBEDDING_DIMENSIONS = 384;
