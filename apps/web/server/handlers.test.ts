import { afterEach, describe, expect, it, vi } from "vitest";
import { handleApi, handleChat as chat, handleEmbed as embed } from "./routes";
import { MODEL_TOO_SLOW, TOO_MANY_REQUESTS, VERIFY_FIRST } from "../src/movies/assistant";
import type { Env, RateLimiter } from "./env";
import { SESSION_COOKIE, signSession } from "./session";
import { TimeoutError } from "./timing";

// The API handlers as the browser reaches them: same-site POST, JSON body, Workers AI behind env.AI.
const post = (path: string, body: unknown) =>
  new Request(`http://localhost:8788${path}`, { method: "POST", headers: { Origin: "http://localhost:8788", "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const allow: RateLimiter = { limit: async () => ({ success: true }) };
const deny: RateLimiter = { limit: async () => ({ success: false }) };
const envWith = (run: (...args: unknown[]) => Promise<unknown>, limits: Partial<Record<"EMBED_LIMIT" | "CHAT_LIMIT" | "ORACLE_LIMIT" | "SESSION_LIMIT", RateLimiter>> = {}) =>
  ({ AI: { run }, EMBED_LIMIT: allow, CHAT_LIMIT: allow, ORACLE_LIMIT: allow, SESSION_LIMIT: allow, SESSION_SECRET: SECRET, TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA", ...limits }) as unknown as Env;
const call = (fn: (request: Request, env: Env) => Promise<Response>, request: Request, env: Env) => fn(request, env);
const chatBody = { messages: [{ role: "user", content: "a heist movie" }] };
const SECRET = "test-session-secret";
/** A chat request with a valid session cookie, as after Turnstile. */
const chatPost = async (body: unknown) => {
  const r = post("/api/movies/chat", body);
  r.headers.set("Cookie", `${SESSION_COOKIE}=${await signSession(SECRET, Math.floor(Date.now() / 1000))}`);
  return r;
};

afterEach(() => vi.restoreAllMocks());

describe("chat endpoint errors", () => {
  it("answers 504 with the slow-model message when the model times out", async () => {
    const res = await call(chat, await chatPost(chatBody), envWith(async () => { throw new TimeoutError("chat timed out"); }));
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ error: MODEL_TOO_SLOW });
  });

  it("answers 502 with a readable message and keeps the internal error in the log only", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(chat, await chatPost(chatBody), envWith(async () => { throw new Error("AiError: 4006: daily free allocation of 10,000 neurons used up (account 1234abcd)"); }));
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "The assistant is unavailable right now. Search and filters still work." });
    expect(text).not.toMatch(/4006|neurons|account/);
    expect(log).toHaveBeenCalled();
  });

  it("rejects a malformed request with 400 before calling the model", async () => {
    const run = vi.fn();
    const res = await call(chat, await chatPost({ messages: [] }), envWith(run));
    expect(res.status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON with 400", async () => {
    const run = vi.fn();
    expect((await call(chat, await chatPost("{not json"), envWith(run))).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });

  it("stops a foreign origin in the /api router, before any handler", async () => {
    const run = vi.fn(async () => ({ choices: [{ message: { content: "ok" } }] }));
    const foreign = new Request("http://localhost:8788/api/movies/chat", { method: "POST", headers: { Origin: "https://evil.example" }, body: JSON.stringify(chatBody) });
    expect((await handleApi(foreign, envWith(run))).status).toBe(403);
    expect(run).not.toHaveBeenCalled();
    expect((await handleApi(await chatPost(chatBody), envWith(run))).status).toBe(200);
  });

  it("answers an unknown API path with a JSON 404", async () => {
    const res = await handleApi(post("/api/movies/nope", {}), envWith(vi.fn()));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });
});

describe("embed endpoint errors", () => {
  it("answers 502 with a readable message when Workers AI fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(embed, post("/api/movies/embed", { text: "heist" }), envWith(async () => { throw new Error("AiError: 3040: capacity"); }));
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Search is unavailable right now. Filters still work." });
  });

  it("answers 502 for a vector of the wrong size", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(embed, post("/api/movies/embed", { text: "heist" }), envWith(async () => ({ data: [[0.1, 0.2]] })));
    expect(res.status).toBe(502);
  });

  it("rejects empty text with 400", async () => {
    const run = vi.fn();
    expect((await call(embed, post("/api/movies/embed", { text: "   " }), envWith(run))).status).toBe(400);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("per-IP rate limits", () => {
  it("answers 429 with a readable message and Retry-After, without calling the model", async () => {
    const run = vi.fn();
    const res = await chat(await chatPost(chatBody), envWith(run, { CHAT_LIMIT: deny }));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("60");
    expect(await res.json()).toEqual({ error: TOO_MANY_REQUESTS });
    expect(run).not.toHaveBeenCalled();
  });

  it("applies the Oracle limit to Oracle questions only", async () => {
    const run = vi.fn(async () => ({ choices: [{ message: { content: "ok" } }] }));
    const env = envWith(run, { ORACLE_LIMIT: deny });
    expect((await chat(await chatPost(chatBody), env)).status).toBe(200);
    expect((await chat(await chatPost({ ...chatBody, tier: "oracle" }), env)).status).toBe(429);
  });

  it("limits searches by meaning", async () => {
    const run = vi.fn();
    expect((await embed(post("/api/movies/embed", { text: "heist" }), envWith(run, { EMBED_LIMIT: deny }))).status).toBe(429);
    expect(run).not.toHaveBeenCalled();
  });

  it("counts per visitor IP", async () => {
    const keys: string[] = [];
    const recorder = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: true }) };
    const run = vi.fn(async () => ({ data: [Array.from({ length: 384 }, () => 0.1)] }));
    const req = post("/api/movies/embed", { text: "heist" });
    req.headers.set("CF-Connecting-IP", "203.0.113.7");
    await embed(req, envWith(run, { EMBED_LIMIT: recorder }));
    expect(keys).toEqual(["203.0.113.7"]);
  });
});

describe("Turnstile session", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sets the session cookie after Cloudflare accepts the token, and refuses a rejected one", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ success: true }));
    const ok = await handleApi(post("/api/movies/session", { token: "XXXX.DUMMY.TOKEN.XXXX" }), envWith(vi.fn()));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Set-Cookie")).toMatch(new RegExp(`^${SESSION_COOKIE}=\\d+\\.[0-9a-f]{64}; Max-Age=3600; Path=/api; HttpOnly; Secure; SameSite=Strict$`));
    vi.stubGlobal("fetch", async () => Response.json({ success: false }));
    expect((await handleApi(post("/api/movies/session", { token: "bad" }), envWith(vi.fn()))).status).toBe(403);
    expect((await handleApi(post("/api/movies/session", {}), envWith(vi.fn()))).status).toBe(400);
  });

  it("answers 429 over the per-IP limit, before asking Cloudflare", async () => {
    const siteverify = vi.fn(async () => Response.json({ success: true }));
    vi.stubGlobal("fetch", siteverify);
    const res = await handleApi(post("/api/movies/session", { token: "XXXX.DUMMY.TOKEN.XXXX" }), envWith(vi.fn(), { SESSION_LIMIT: deny }));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: TOO_MANY_REQUESTS });
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("refuses chat without a session cookie, before calling the model", async () => {
    const run = vi.fn();
    const res = await chat(post("/api/movies/chat", chatBody), envWith(run));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: VERIFY_FIRST });
    expect(run).not.toHaveBeenCalled();
  });
});
