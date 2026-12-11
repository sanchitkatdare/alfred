import { MODEL_TOO_SLOW, TOO_MANY_REQUESTS, VERIFY_FIRST } from "../src/movies/assistant";
import { CHAT_TIER_MODELS, CHAT_TIER_TIMEOUT_MS, chatRequestSchema, runMovieChat } from "./chat";
import { embedQuery, embedRequestSchema } from "./embed";
import type { Env, RateLimiter } from "./env";
import { guardApiRequest, readJsonBody } from "./http";
import { hasSession, sessionCookie, signSession, verifyTurnstile } from "./session";
import { TimeoutError } from "./timing";

const now = () => Math.floor(Date.now() / 1000);

/** The visitor's IP as Cloudflare reports it. Local development has none, so all local requests share one key. */
const clientKey = (request: Request) => request.headers.get("CF-Connecting-IP") ?? "local";

/** Checks each limiter in order; the first one over its limit answers 429. */
async function overLimit(request: Request, ...limiters: RateLimiter[]): Promise<Response | null> {
  for (const limiter of limiters) {
    if (!(await limiter.limit({ key: clientKey(request) })).success) {
      return Response.json({ error: TOO_MANY_REQUESTS }, { status: 429, headers: { "Retry-After": "60" } });
    }
  }
  return null;
}

/** POST /api/movies/embed: query text to a 384-dimension vector. */
export async function handleEmbed(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = embedRequestSchema.safeParse(body.value);
  if (!parsed.success) return Response.json({ error: "Invalid request" }, { status: 400 });
  const limited = await overLimit(request, env.EMBED_LIMIT);
  if (limited) return limited;
  try {
    return Response.json(await embedQuery(env, parsed.data.text));
  } catch (e) {
    // Details stay in the server log. Common cause: daily Workers AI allocation used up.
    console.error("embed failed", e);
    return Response.json({ error: "Search is unavailable right now. Filters still work." }, { status: 502 });
  }
}

/** POST /api/movies/session: checks a Turnstile token and sets the session cookie that /api/movies/chat requires. */
export async function handleSession(request: Request, env: Env): Promise<Response> {
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const token = (body.value as { token?: unknown } | null)?.token;
  if (typeof token !== "string" || !token || token.length > 2048) return Response.json({ error: "Invalid request" }, { status: 400 });
  const limited = await overLimit(request, env.SESSION_LIMIT);
  if (limited) return limited;
  if (!(await verifyTurnstile(token, env.TURNSTILE_SECRET_KEY, request.headers.get("CF-Connecting-IP")))) {
    return Response.json({ error: "Verification failed. Reload the page and try again." }, { status: 403 });
  }
  return Response.json({ ok: true }, { headers: { "Set-Cookie": sessionCookie(await signSession(env.SESSION_SECRET, now()), request.url) } });
}

/** POST /api/movies/chat: one model call of the browser's agent loop. Needs the session cookie from /api/movies/session. */
export async function handleChat(request: Request, env: Env): Promise<Response> {
  if (!(await hasSession(request, env.SESSION_SECRET, now()))) return Response.json({ error: VERIFY_FIRST }, { status: 401 });
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = chatRequestSchema.safeParse(body.value);
  if (!parsed.success) return Response.json({ error: "Invalid request", details: parsed.error.issues.map((i) => i.message) }, { status: 400 });
  const limited = await overLimit(request, env.CHAT_LIMIT, ...(parsed.data.tier === "oracle" ? [env.ORACLE_LIMIT] : []));
  if (limited) return limited;
  try {
    const { message, usage, model } = await runMovieChat(env, parsed.data.messages, { model: CHAT_TIER_MODELS[parsed.data.tier], timeoutMs: CHAT_TIER_TIMEOUT_MS[parsed.data.tier] });
    return Response.json({ message, usage, model });
  } catch (e) {
    if (e instanceof TimeoutError) return Response.json({ error: MODEL_TOO_SLOW }, { status: 504 });
    // Details stay in the server log. Common causes: daily Workers AI allocation used up, AI Gateway rate limit.
    console.error("chat failed", e);
    return Response.json({ error: "The assistant is unavailable right now. Search and filters still work." }, { status: 502 });
  }
}

const ROUTES: Record<string, (request: Request, env: Env) => Promise<Response>> = {
  "/api/movies/embed": handleEmbed,
  "/api/movies/chat": handleChat,
  "/api/movies/session": handleSession,
};

/** Every /api request: the same-site guard first, then the route. Unknown paths get a JSON 404. */
export async function handleApi(request: Request, env: Env): Promise<Response> {
  const blocked = guardApiRequest(request);
  if (blocked) return blocked;
  const route = ROUTES[new URL(request.url).pathname];
  return route ? route(request, env) : Response.json({ error: "Not found" }, { status: 404 });
}
