// Turnstile before the assistant (security step 5). The page solves Turnstile once and the server sets a session cookie
// for /api/movies/chat (see server/session.ts). Local development uses Cloudflare's test site key, which always passes;
// a production build sets VITE_TURNSTILE_SITE_KEY.

declare global {
  interface Window {
    turnstile?: {
      render(container: HTMLElement, options: { sitekey: string; appearance?: string; callback(token: string): void; "error-callback"?(): void; "timeout-callback"?(): void }): string;
      remove(widgetId: string): void;
    };
  }
}

export const TEST_SITE_KEY = "1x00000000000000000000AA";
const SITE_KEY = (import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined) || TEST_SITE_KEY;
const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
/** The server's cookie lasts 60 minutes; ask again after 50, so a question never starts on a cookie about to expire. */
const SESSION_MS = 50 * 60 * 1000;

let sessionUntil = 0;
let script: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (!script) {
    script = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = SCRIPT_URL;
      s.async = true;
      s.onload = () => resolve();
      s.onerror = () => {
        script = null;
        reject(new Error("Could not load the human check. Check your connection and try again."));
      };
      document.head.append(s);
    });
  }
  return script;
}

/**
 * A Turnstile token. The widget stays invisible unless Cloudflare needs the visitor to click.
 * It ends when the visitor solves it, when Cloudflare reports an error or an unsolved challenge, or when `signal` aborts.
 */
async function getToken(container: HTMLElement, signal?: AbortSignal): Promise<string> {
  await loadScript();
  signal?.throwIfAborted();
  const turnstile = window.turnstile;
  if (!turnstile) throw new Error("Could not load the human check. Check your connection and try again.");
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      signal?.removeEventListener("abort", onAbort);
      turnstile.remove(id);
      settle();
    };
    const onAbort = () => finish(() => reject(signal!.reason));
    const id = turnstile.render(container, {
      sitekey: SITE_KEY,
      appearance: "interaction-only",
      callback: (token) => finish(() => resolve(token)),
      "error-callback": () => finish(() => reject(new Error("The human check failed. Reload the page and try again."))),
      "timeout-callback": () => finish(() => reject(new Error("The human check timed out. Search again to retry."))),
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Makes sure the server has a session for the assistant: nothing to do while one is fresh. `signal` cancels the check. */
export async function ensureSession(container: HTMLElement, signal?: AbortSignal, fetchImpl: typeof fetch = (...args) => fetch(...args)): Promise<void> {
  if (Date.now() < sessionUntil) return;
  const token = await getToken(container, signal);
  const res = await fetchImpl("/api/movies/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }), signal });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null;
    // No readable reply from a 5xx: keep the status, so friendlyError says the server cannot be reached.
    throw new Error(data?.error ?? (res.status >= 500 ? `Request failed (HTTP ${res.status})` : "The human check failed. Reload the page and try again."));
  }
  sessionUntil = Date.now() + SESSION_MS;
}

/** The server refused the session (401): the next question runs the human check again. */
export function forgetSession(): void {
  sessionUntil = 0;
}
