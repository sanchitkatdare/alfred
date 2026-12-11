/**
 * Error states in a real browser. Each scenario fakes one failure (a dropped download, a server error,
 * an empty model reply, blocked storage) and checks what the visitor sees. The API is faked, so no AI calls.
 * Needs the page server (`pnpm --filter @alfred/web dev:vite`, or `pnpm dev`) and Google Chrome.
 *
 *   pnpm --filter @alfred/web error-states [--url http://localhost:5173]
 */
import { parseArgs } from "node:util";
import { chromium, type Page, type Route } from "playwright-core";

const { values: cli } = parseArgs({ options: { url: { type: "string", default: "http://localhost:5173" } } });

const SEMANTIC = "a heist that goes wrong";
const ASSISTANT = "suggest two heist movies with a twist and explain why";
const TIMEOUT = 15_000;

const json = (route: Route, status: number, body: unknown) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
const fakeVector = (route: Route) => json(route, 200, { vector: Array.from({ length: 384 }, (_, i) => Math.sin(i)) });
const reply = (content: string) => (route: Route) => json(route, 200, { message: { role: "assistant", content }, model: "fake" });
/** Fails the first `times` requests, then lets the rest through. */
const failFirst = (times: number, fail: (route: Route) => Promise<void>) => {
  let n = 0;
  return (route: Route) => (n++ < times ? fail(route) : route.continue());
};

async function ask(page: Page, text: string) {
  const q = page.locator("#q:not([disabled])");
  await q.waitFor({ timeout: TIMEOUT });
  await q.fill(text);
  await q.press("Enter");
}
const see = (page: Page, text: string | RegExp) => page.getByText(text).first().waitFor({ timeout: TIMEOUT });
async function notSee(page: Page, text: string | RegExp) {
  if (await page.getByText(text).count()) throw new Error(`unexpected text: ${text}`);
}
/** Questions counted toward today's cap in this browser. */
const questionsCounted = (page: Page) => page.evaluate(`JSON.parse(localStorage.getItem("alfred.questions") ?? "null")?.count ?? 0`) as Promise<number>;
async function expectCounted(page: Page, n: number) {
  const counted = await questionsCounted(page);
  if (counted !== n) throw new Error(`${counted} questions counted toward the daily cap, expected ${n}`);
}
/** A Turnstile stand-in; `onRender` is page code that runs with the widget options `o`. */
const fakeTurnstile = (page: Page, onRender: string) =>
  page.route("https://challenges.cloudflare.com/**", (r) => r.fulfill({ contentType: "text/javascript", body: `window.turnstile = { render(el, o) { ${onRender} return "w"; }, remove() {} };` }));

const scenarios: { name: string; setup?(page: Page): Promise<unknown>; check(page: Page): Promise<void> }[] = [
  {
    name: "catalog download fails: readable message, Try again loads the page",
    setup: (page) => page.route("**/data/catalog-meta.json", failFirst(1, (r) => r.abort("internetdisconnected"))),
    async check(page) {
      await see(page, "Could not load the movies. Check your connection and try again.");
      await notSee(page, /seed|TMDB_TOKEN/);
      await page.getByRole("button", { name: "Try again" }).click();
      await page.locator("#q:not([disabled])").waitFor({ timeout: TIMEOUT });
    },
  },
  {
    name: "catalog file missing (before a seed run): developer instructions",
    setup: (page) => page.route("**/data/catalog-meta.json", (r) => r.fulfill({ status: 404, body: "Not found" })),
    check: (page) => see(page, "The movie catalog is missing."),
  },
  {
    name: "synopses fail: the search bar still enables",
    setup: (page) => page.route("**/data/catalog-synopses.json", (r) => r.abort("failed")),
    check: (page) => page.locator("#q:not([disabled])").waitFor({ timeout: TIMEOUT }),
  },
  {
    name: "embedding server fails: search shows the server's message",
    setup: (page) => page.route("**/api/movies/embed", (r) => json(r, 502, { error: "Search is unavailable right now. Filters still work." })),
    async check(page) {
      await ask(page, SEMANTIC);
      await see(page, "Search is unavailable right now. Filters still work.");
    },
  },
  {
    name: "vector file fails: an error, then the next search loads it again",
    async setup(page) {
      await page.route("**/api/movies/embed", fakeVector);
      // The first request is the background load; the second is the first search's retry.
      await page.route("**/data/catalog-vectors.*", failFirst(2, (r) => r.abort("failed")));
    },
    async check(page) {
      await ask(page, SEMANTIC);
      await page.getByRole("alert").first().waitFor({ timeout: TIMEOUT });
      await ask(page, SEMANTIC);
      await page.getByRole("heading", { name: "Best matches by meaning" }).waitFor({ timeout: TIMEOUT });
    },
  },
  {
    name: "assistant returns an empty answer: failure with Ask Oracle",
    setup: (page) => page.route("**/api/movies/chat", reply("")),
    async check(page) {
      await ask(page, ASSISTANT);
      await see(page, "Alfred gave no answer. Try again, or ask Oracle.");
      await page.getByRole("button", { name: "Ask Oracle" }).waitFor({ timeout: TIMEOUT });
      await notSee(page, "(no answer)");
    },
  },
  {
    name: "assistant model too slow (504): timeout message with Ask Oracle",
    setup: (page) => page.route("**/api/movies/chat", (r) => json(r, 504, { error: "The model took too long." })),
    async check(page) {
      await ask(page, ASSISTANT);
      await see(page, /Alfred took too long\. Try again, or ask Oracle\./);
      await page.getByRole("button", { name: "Ask Oracle" }).waitFor({ timeout: TIMEOUT });
    },
  },
  {
    name: "assistant server fails (502): the server's message, no raw error",
    setup: (page) => page.route("**/api/movies/chat", (r) => json(r, 502, { error: "The assistant is unavailable right now. Search and filters still work." })),
    async check(page) {
      await ask(page, ASSISTANT);
      await see(page, "The assistant is unavailable right now. Search and filters still work.");
      await notSee(page, /LLM provider|HTTP 502/);
    },
  },
  {
    name: "user presses Stop: Stopped, without Ask Oracle",
    setup: (page) => page.route("**/api/movies/chat", () => {}), // never answers
    async check(page) {
      await ask(page, ASSISTANT);
      await page.getByRole("button", { name: "Stop" }).click({ timeout: TIMEOUT });
      await see(page, "Stopped.");
      await notSee(page, "Ask Oracle");
    },
  },
  {
    name: "the first character switches to the search view, and clearing returns to the centered view",
    async check(page) {
      const q = page.locator("#q:not([disabled])");
      await q.waitFor({ timeout: TIMEOUT });
      await page.locator(".sim.home").waitFor({ timeout: TIMEOUT });
      await q.press("x");
      await page.locator(".sim:not(.home)").waitFor({ timeout: TIMEOUT });
      if (!(await page.evaluate("document.activeElement?.id === 'q'"))) throw new Error("the input lost focus after the switch");
      await q.press("Backspace");
      await page.locator(".sim.home").waitFor({ timeout: TIMEOUT });
    },
  },
  {
    name: "an answer is dismissed when the input is edited or cleared",
    setup: (page) => page.route("**/api/movies/chat", reply("Try Heist (2001).")),
    async check(page) {
      const panel = page.locator(".assistant");
      await ask(page, ASSISTANT);
      await panel.waitFor({ timeout: TIMEOUT });
      await page.locator("#q").fill(ASSISTANT.replace(" why", ""));
      await panel.waitFor({ state: "detached", timeout: TIMEOUT });
      await ask(page, ASSISTANT);
      await panel.waitFor({ timeout: TIMEOUT });
      await page.getByRole("button", { name: "Clear search" }).click();
      await panel.waitFor({ state: "detached", timeout: TIMEOUT });
      await page.locator(".sim.home").waitFor({ timeout: TIMEOUT });
    },
  },
  {
    name: "daily assistant cap reached: a clear message, no question sent",
    async setup(page) {
      const today = new Date().toISOString().slice(0, 10);
      await page.addInitScript(`localStorage.setItem("alfred.questions", JSON.stringify({ day: "${today}", count: 10 }));`);
      await page.route("**/api/movies/chat", () => { throw new Error("the assistant was called past the daily cap"); });
    },
    async check(page) {
      await ask(page, ASSISTANT);
      await see(page, /You have asked 10 assistant questions today\. The assistant resumes at 00:00 UTC/);
    },
  },
  {
    name: "too many requests (429): the server's message, and the question is not counted",
    setup: (page) => page.route("**/api/movies/chat", (r) => json(r, 429, { error: "Too many requests from your network. Wait a minute and try again." })),
    async check(page) {
      await ask(page, ASSISTANT);
      await see(page, "Too many requests from your network. Wait a minute and try again.");
      await expectCounted(page, 0);
    },
  },
  {
    name: "model too slow (504): the question still counts, since the model ran",
    setup: (page) => page.route("**/api/movies/chat", (r) => json(r, 504, { error: "The model took too long." })),
    async check(page) {
      await ask(page, ASSISTANT);
      await see(page, /Ask Oracle/);
      await expectCounted(page, 1);
    },
  },
  {
    name: "session lost (401): the human check runs again and the question is answered",
    async setup(page) {
      let sessions = 0;
      await page.route("**/api/movies/session", (r) => { sessions++; return json(r, 200, { ok: true }); });
      // Refused until the page runs the human check a second time.
      await page.route("**/api/movies/chat", (r) => (sessions >= 2 ? reply("Try Heat (1995).")(r) : json(r, 401, { error: "Verify you are human before asking the assistant. Reload the page and try again." })));
    },
    async check(page) {
      await ask(page, ASSISTANT);
      await see(page, "Try Heat (1995).");
      await notSee(page, /Verify you are human/);
      await expectCounted(page, 1);
    },
  },
  {
    name: "Ask Oracle at the daily cap: the cap message, and the answer stays",
    async setup(page) {
      const today = new Date().toISOString().slice(0, 10);
      await page.addInitScript(`localStorage.setItem("alfred.questions", JSON.stringify({ day: "${today}", count: 9 }));`);
      await page.route("**/api/movies/chat", (r) => json(r, 504, { error: "The model took too long." }));
    },
    async check(page) {
      await ask(page, ASSISTANT);
      await page.getByRole("button", { name: /Ask Oracle/ }).first().click();
      await see(page, /You have asked 10 assistant questions today/);
      await see(page, ASSISTANT);
    },
  },
  {
    name: "human check not solved in time: a message, Search works again, nothing counted",
    async setup(page) {
      await fakeTurnstile(page, `setTimeout(() => o["timeout-callback"]());`);
      await page.route("**/api/movies/chat", () => { throw new Error("the assistant was called without a session"); });
    },
    async check(page) {
      await ask(page, ASSISTANT);
      await see(page, "The human check timed out. Search again to retry.");
      await page.getByRole("button", { name: "Search", exact: true }).and(page.locator(":enabled")).waitFor({ timeout: TIMEOUT });
      await expectCounted(page, 0);
    },
  },
  {
    name: "editing the text during the human check cancels the question",
    async setup(page) {
      // A challenge that waits for a click that never comes.
      await fakeTurnstile(page, "");
      await page.route("**/api/movies/chat", () => { throw new Error("the assistant answered the old text"); });
    },
    async check(page) {
      await ask(page, ASSISTANT);
      await page.getByRole("img", { name: "Searching" }).waitFor({ timeout: TIMEOUT });
      await page.locator("#q").fill("korean thriller");
      await page.getByRole("button", { name: "Search", exact: true }).and(page.locator(":enabled")).waitFor({ timeout: TIMEOUT });
      await notSee(page, /human check/i);
      await expectCounted(page, 0);
    },
  },
  {
    name: "human check rejected: the server's message, no question sent",
    async setup(page) {
      await page.route("**/api/movies/session", (r) => json(r, 403, { error: "Verification failed. Reload the page and try again." }));
      await page.route("**/api/movies/chat", () => { throw new Error("the assistant was called without a session"); });
    },
    async check(page) {
      await ask(page, ASSISTANT);
      await see(page, "Verification failed. Reload the page and try again.");
    },
  },
  {
    name: "storage blocked (private mode): the page works and Mark watched hides the movie",
    setup: (page) =>
      // A string, not a function: tsx rewrites functions with helpers that do not exist in the page.
      page.addInitScript(`Object.defineProperty(window, "localStorage", { get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });`),
    async check(page) {
      await ask(page, "korean thriller");
      const first = page.locator(".results .row").first();
      const title = (await first.locator(".t").innerText()).trim();
      await first.click();
      await page.getByRole("button", { name: "Mark watched" }).click();
      await see(page, "1 hidden because you marked them watched.");
      if ((await page.locator(".results .t").first().innerText()).trim() === title) throw new Error("the watched movie is still first");
    },
  },
];

const browser = await chromium.launch({ channel: "chrome" });
const failures: string[] = [];
try {
  for (const s of scenarios) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    try {
      // Offline Turnstile and session: the widget answers at once with Cloudflare's dummy token; scenarios may override.
      await page.route("https://challenges.cloudflare.com/**", (r) =>
        r.fulfill({ contentType: "text/javascript", body: `window.turnstile = { render(el, o) { setTimeout(() => o.callback("XXXX.DUMMY.TOKEN.XXXX")); return "w"; }, remove() {} };` }),
      );
      await page.route("**/api/movies/session", (r) => json(r, 200, { ok: true }));
      await s.setup?.(page);
      await page.goto(cli.url!);
      await s.check(page);
      if (errors.length) throw new Error(`uncaught page error: ${errors[0]}`);
      console.log(`pass  ${s.name}`);
    } catch (e) {
      failures.push(s.name);
      console.log(`FAIL  ${s.name}\n      ${(e as Error).message.split("\n")[0]}`);
    } finally {
      await page.close();
    }
  }
} finally {
  await browser.close();
}
console.log(failures.length ? `\n${failures.length} of ${scenarios.length} failed.` : `\nAll ${scenarios.length} error states pass.`);
process.exit(failures.length ? 1 : 0);
