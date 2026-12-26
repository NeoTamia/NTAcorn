// Chromium aborts its requests with net::ERR_NETWORK_CHANGED whenever the machine's network
// interfaces change, which a Docker daemon does each time a container starts or stops (lot X saw it
// too). The run cannot keep the daemon still (it is shared on a workstation), so a step that failed
// that way, and only that way, is replayed. Each replay is recorded as a `retry` annotation, which
// the report lists: a failure for any other reason fails the criterion at once.
import { test, type Browser, type BrowserContext, type Page, type Request } from "@playwright/test";

const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";
const ATTEMPTS = 3;

/**
 * Runs `action`, replaying it when it failed while one of the page's requests was aborted by a
 * network change. `action` must start from a known state (a navigation) and be safe to repeat.
 */
export async function retryOnNetworkChange<T>(page: Page, what: string, action: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    let changed = false;
    const onFailed = (request: Request) => {
      if (request.failure()?.errorText.includes(NETWORK_CHANGED)) changed = true;
    };
    page.on("requestfailed", onFailed);
    try {
      // Replays are sequential by nature.
      // oxlint-disable-next-line no-await-in-loop
      return await action();
    } catch (error) {
      const aborted = changed || String(error).includes(NETWORK_CHANGED);
      if (!aborted || attempt >= ATTEMPTS) throw error;
      test
        .info()
        .annotations.push({ type: "retry", description: `${what}: ${NETWORK_CHANGED}, attempt ${attempt + 1}` });
    } finally {
      page.off("requestfailed", onFailed);
    }
  }
}

const hardened = new WeakSet<object>();

/** Navigations of the page replay a network change. */
export function hardenPage(page: Page): Page {
  if (hardened.has(page)) return page;
  hardened.add(page);
  const goto = page.goto.bind(page);
  const reload = page.reload.bind(page);
  page.goto = (url, options) => retryOnNetworkChange(page, `goto ${url}`, () => goto(url, options));
  page.reload = options => retryOnNetworkChange(page, "reload", () => reload(options));
  return page;
}

function hardenContext(context: BrowserContext): BrowserContext {
  if (hardened.has(context)) return context;
  hardened.add(context);
  const newPage = context.newPage.bind(context);
  context.newPage = async () => hardenPage(await newPage());
  return context;
}

/** Every page of every context the browser opens from now on. */
export function hardenBrowser(browser: Browser): void {
  if (hardened.has(browser)) return;
  hardened.add(browser);
  const newContext = browser.newContext.bind(browser);
  const newPage = browser.newPage.bind(browser);
  browser.newContext = async options => hardenContext(await newContext(options));
  browser.newPage = async options => hardenPage(await newPage(options));
}
