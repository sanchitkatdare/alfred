// Turnstile check before the assistant: the browser solves Turnstile once, this server verifies the token with Cloudflare
// and sets a signed session cookie. One question makes up to 5 chat calls and a Turnstile token is single-use,
// so the cookie, not the token, is what /api/movies/chat checks.

export const SESSION_COOKIE = "alfred_session";
/** One hour. The browser asks for a new session a little before this. */
export const SESSION_SECONDS = 3600;
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(data)));
}

/** Compares two strings in time that does not depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Cookie value: the expiry time in seconds and its signature. */
export async function signSession(secret: string, nowSeconds: number): Promise<string> {
  const expires = String(nowSeconds + SESSION_SECONDS);
  return `${expires}.${await hmac(secret, expires)}`;
}

/** True when the request carries an unexpired session cookie signed with this secret. */
export async function hasSession(request: Request, secret: string, nowSeconds: number): Promise<boolean> {
  const cookie = request.headers.get("Cookie") ?? "";
  const value = cookie.split(/;\s*/).find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1);
  const [expires, signature] = value?.split(".") ?? [];
  if (!expires || !signature || !/^\d+$/.test(expires) || Number(expires) <= nowSeconds) return false;
  return sameText(signature, await hmac(secret, expires));
}

/** `Secure` everywhere except plain-http local development, where some browsers (older Safari) would drop the cookie. */
export function sessionCookie(value: string, requestUrl: string): string {
  const url = new URL(requestUrl);
  const localHttp = url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  return `${SESSION_COOKIE}=${value}; Max-Age=${SESSION_SECONDS}; Path=/api; HttpOnly;${localHttp ? "" : " Secure;"} SameSite=Strict`;
}

/** Asks Cloudflare whether the Turnstile token is valid. Network failures count as not valid. */
export async function verifyTurnstile(token: string, secret: string, ip: string | null, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  try {
    const res = await fetchImpl(SITEVERIFY_URL, { method: "POST", body: form });
    return ((await res.json()) as { success?: boolean }).success === true;
  } catch {
    return false;
  }
}
