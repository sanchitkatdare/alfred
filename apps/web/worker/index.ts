// The deployed Worker. Static files (the built page and public/data) are served as assets without running this code;
// wrangler.jsonc sends only /api/* here (`run_worker_first`).
import type { Env } from "../server/env";
import { handleApi } from "../server/routes";

const SERVER_ERROR = "Something went wrong on the server. Search and filters still work.";

/** API answers are JSON for our page only: no sniffing, no caching, no framing. Static files get theirs from public/_headers. */
function withApiHeaders(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set("X-Content-Type-Options", "nosniff");
  out.headers.set("Cache-Control", "no-store");
  out.headers.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  return out;
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname.startsWith("/api/")) {
      try {
        return withApiHeaders(await handleApi(request, env));
      } catch (e) {
        // Details stay in the server log. Common cause: a secret (SESSION_SECRET, TURNSTILE_SECRET_KEY) is not set.
        console.error("api failed", e);
        return withApiHeaders(Response.json({ error: SERVER_ERROR }, { status: 500 }));
      }
    }
    return env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
