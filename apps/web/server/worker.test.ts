import { describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import type { Env } from "./env";

describe("Worker", () => {
  it("answers a JSON 500 with the API headers when a handler throws (here: SESSION_SECRET not set)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const allow = { limit: async () => ({ success: true }) };
    const env = { SESSION_LIMIT: allow, TURNSTILE_SECRET_KEY: "x" } as unknown as Env;
    vi.stubGlobal("fetch", async () => Response.json({ success: true }));
    try {
      const request = new Request("https://alfred.example/api/movies/session", { method: "POST", headers: { Origin: "https://alfred.example", "Content-Type": "application/json" }, body: JSON.stringify({ token: "t" }) });
      const res = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, env);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: "Something went wrong on the server. Search and filters still work." });
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(error).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      error.mockRestore();
    }
  });
});
