import { describe, expect, it, vi } from "vitest";
import { hasSession, SESSION_COOKIE, SESSION_SECONDS, sessionCookie, signSession, verifyTurnstile } from "./session";

const withCookie = (cookie: string) => new Request("http://localhost/api/movies/chat", { headers: { Cookie: cookie } });
const NOW = 1_800_000_000;

describe("session cookie", () => {
  it("accepts its own signature until it expires", async () => {
    const value = await signSession("s3cret", NOW);
    expect(await hasSession(withCookie(`other=1; ${SESSION_COOKIE}=${value}`), "s3cret", NOW + 10)).toBe(true);
    expect(await hasSession(withCookie(`${SESSION_COOKIE}=${value}`), "s3cret", NOW + SESSION_SECONDS)).toBe(false);
  });

  it("rejects a changed expiry, a different secret, junk and no cookie", async () => {
    const value = await signSession("s3cret", NOW);
    const [, signature] = value.split(".");
    expect(await hasSession(withCookie(`${SESSION_COOKIE}=${NOW + 99_999}.${signature}`), "s3cret", NOW)).toBe(false);
    expect(await hasSession(withCookie(`${SESSION_COOKIE}=${value}`), "other", NOW)).toBe(false);
    expect(await hasSession(withCookie(`${SESSION_COOKIE}=abc`), "s3cret", NOW)).toBe(false);
    expect(await hasSession(withCookie(""), "s3cret", NOW)).toBe(false);
  });

  it("sets an HttpOnly, Secure, same-site cookie for the API only; not Secure on plain-http localhost", () => {
    expect(sessionCookie("v", "https://alfred.example/api/movies/session")).toBe(`${SESSION_COOKIE}=v; Max-Age=${SESSION_SECONDS}; Path=/api; HttpOnly; Secure; SameSite=Strict`);
    expect(sessionCookie("v", "http://alfred.example/api/movies/session")).toContain("; Secure;");
    expect(sessionCookie("v", "http://localhost:8788/api/movies/session")).toBe(`${SESSION_COOKIE}=v; Max-Age=${SESSION_SECONDS}; Path=/api; HttpOnly; SameSite=Strict`);
  });
});

describe("verifyTurnstile", () => {
  it("sends the secret, token and visitor IP to Cloudflare and reads success", async () => {
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const form = init!.body as FormData;
      expect([form.get("secret"), form.get("response"), form.get("remoteip")]).toEqual(["sk", "tok", "203.0.113.7"]);
      return Response.json({ success: true });
    });
    expect(await verifyTurnstile("tok", "sk", "203.0.113.7", fetchImpl as unknown as typeof fetch)).toBe(true);
  });

  it("treats a failed check or a network error as not verified", async () => {
    expect(await verifyTurnstile("tok", "sk", null, (async () => Response.json({ success: false })) as unknown as typeof fetch)).toBe(false);
    expect(await verifyTurnstile("tok", "sk", null, (async () => { throw new TypeError("network"); }) as unknown as typeof fetch)).toBe(false);
  });
});
