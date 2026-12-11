// Daily assistant cap per browser (security step 5): spreads the shared free 10,000 neurons a day across visitors.
// Soft by design (clearing storage resets it); the per-IP limits and Turnstile on the server are the hard limits.
import { TOO_MANY_REQUESTS, VERIFY_FIRST } from "./assistant";

export const DAILY_QUESTIONS = 10;
const KEY = "alfred.questions";
export const CAP_REACHED = `You have asked ${DAILY_QUESTIONS} assistant questions today. The assistant resumes at 00:00 UTC; search and filters still work.`;

type GetStorage = () => Pick<Storage, "getItem" | "setItem">;
const browserStorage: GetStorage = () => localStorage;
const utcDay = (now: Date) => now.toISOString().slice(0, 10);

/** Questions asked today in this browser. A new UTC day, a damaged value or blocked storage count as zero. */
export function questionsToday(now = new Date(), storage = browserStorage): number {
  try {
    const value = JSON.parse(storage().getItem(KEY) ?? "null") as { day?: string; count?: number } | null;
    return value?.day === utcDay(now) && typeof value.count === "number" ? value.count : 0;
  } catch {
    return 0;
  }
}

/** Counts one question. Blocked storage: nothing is counted, so the cap does not apply in that browser. */
export function recordQuestion(now = new Date(), storage = browserStorage): void {
  try {
    storage().setItem(KEY, JSON.stringify({ day: utcDay(now), count: questionsToday(now, storage) + 1 }));
  } catch {
    // Storage blocked or full.
  }
}

/**
 * A finished question counts unless the server refused it (per-IP limit, no session) before any model call finished:
 * such a question used no neurons. A refusal on a later call still counts, because the earlier calls ran.
 */
export const countsTowardCap = (error: string | undefined, modelCalls: number) => modelCalls > 0 || (error !== TOO_MANY_REQUESTS && error !== VERIFY_FIRST);
