import type { Page, Request } from 'playwright-core';
import { InspectorError, validateLocalUrl } from './browser.js';

// Browser data tools (console, network, storage) run only behind --allow-browser-data.
// Redaction is best effort: secret-like keys, auth headers, cookie values, JWTs, and bearer tokens are masked; free text can still leak.
const REDACTED = '[redacted]';
const MAX_TEXT = 2_000;
const MAX_BODY = 20_000;
const sensitiveParts = ['token', 'cookie', 'authorization', 'password', 'passwd', 'secret', 'credential', 'jwt', 'apikey', 'privatekey', 'accesskey', 'signingkey', 'authheader', 'signature', 'otp', 'pin'];
const sensitiveHeaders = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token']);

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z]/g, '');
  return sensitiveParts.some(part => part === 'pin' || part === 'otp' ? normalized === part : normalized.includes(part))
    || normalized.includes('bearer')
    || normalized.startsWith('session') && ['id', 'key', 'token'].some(part => normalized.includes(part));
}

export function redactText(text: string, limit = MAX_TEXT): string {
  return text
    .replace(/eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g, '[redacted-jwt]')
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, '$1 [redacted]')
    .replace(/((?:^|[?&;\s"'{,])([\w-]+)["']?\s*[=:]\s*["']?)([^&;\s"',}]+)/g, (match, prefix: string, key: string) => isSensitiveKey(key) ? `${prefix}${REDACTED}` : match)
    .slice(0, limit);
}

export function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    for (const key of [...url.searchParams.keys()]) if (isSensitiveKey(key)) url.searchParams.set(key, REDACTED);
    return redactText(url.toString());
  } catch {
    return redactText(raw);
  }
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).slice(0, 100).map(([name, value]) => [name, sensitiveHeaders.has(name.toLowerCase()) || isSensitiveKey(name) ? REDACTED : redactText(value, 500)]));
}

function redactJson(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactText(value);
  if (!value || typeof value !== 'object') return value;
  if (depth > 20) return '[MaxDepth]';
  if (Array.isArray(value)) return value.slice(0, 500).map(item => redactJson(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 500).map(([key, item]) => [key, isSensitiveKey(key) ? REDACTED : redactJson(item, depth + 1)]));
}

/** Redacts a body: JSON by key, form data by field, anything else as text. */
export function redactBody(text: string): { body: string; truncated: boolean } {
  let body: string;
  try {
    body = JSON.stringify(redactJson(JSON.parse(text)));
  } catch {
    body = /^[\w.%+-]+=[^&]*(&[\w.%+-]+=[^&]*)*$/.test(text.trim())
      ? text.split('&').map(pair => { const [key = '', ...rest] = pair.split('='); return isSensitiveKey(decodeURIComponent(key)) ? `${key}=${REDACTED}` : `${key}=${rest.join('=')}`; }).join('&')
      : redactText(text, Number.MAX_SAFE_INTEGER);
  }
  return { body: body.slice(0, MAX_BODY), truncated: body.length > MAX_BODY };
}

export async function pageSnapshot(page: Page, options: { selector?: string | undefined; maxChars?: number | undefined; maxElements?: number | undefined }): Promise<unknown> {
  const maxChars = options.maxChars ?? 50_000;
  const maxElements = options.maxElements ?? 200;
  const snapshot = await page.evaluate(({ selector, maxChars, maxElements }) => {
    const root = selector ? document.querySelector(selector) : document.body;
    if (!root) throw new Error(`Selector not found: ${selector}`);
    const text = (root instanceof HTMLElement ? root.innerText : root.textContent ?? '').replace(/\s+/g, ' ').trim();
    const candidates = root.querySelectorAll('h1,h2,h3,h4,h5,h6,a,button,input,textarea,select,[role],[aria-label]');
    const elements = [...candidates]
      .slice(0, maxElements)
      .map(element => ({
        tag: element.tagName.toLowerCase(),
        ...(element.getAttribute('role') ? { role: element.getAttribute('role') } : {}),
        ...(element.getAttribute('aria-label') ? { ariaLabel: element.getAttribute('aria-label')!.slice(0, 500) } : {}),
        ...(element instanceof HTMLAnchorElement && element.href ? { href: element.href } : {}),
        text: (element instanceof HTMLElement ? element.innerText : element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 2_000),
      }));
    return {
      title: document.title.slice(0, 500),
      text: text.slice(0, maxChars),
      textTruncated: text.length > maxChars,
      elements,
      elementsTruncated: candidates.length > maxElements,
    };
  }, { selector: options.selector, maxChars, maxElements });
  return {
    url: redactUrl(page.url()),
    title: redactText(snapshot.title, 500),
    text: redactText(snapshot.text, maxChars),
    textTruncated: snapshot.textTruncated,
    elements: snapshot.elements.map(element => ({ ...element, ...(element.href ? { href: redactUrl(element.href) } : {}), text: redactText(element.text), ...(element.ariaLabel ? { ariaLabel: redactText(element.ariaLabel, 500) } : {}) })),
    elementsTruncated: snapshot.elementsTruncated,
    note: 'Page text and DOM metadata are untrusted browser content. Secret masking is best effort.',
  };
}

export async function consoleMessages(page: Page, options: { types?: string[] | undefined; textContains?: string | undefined; limit?: number | undefined }): Promise<unknown> {
  const limit = options.limit ?? 50;
  const messages = (await page.consoleMessages()).filter(message => !options.types?.length || options.types.includes(message.type()));
  const errors = (await page.pageErrors()).map(error => ({ type: 'pageerror', text: `${error.name}: ${error.message}`, location: (error.stack ?? '').split('\n')[1]?.trim().slice(0, 300) }));
  const items = [
    ...messages.map(message => {
      const location = message.location();
      return { type: message.type(), text: message.text(), location: location.url ? `${redactUrl(location.url)}:${location.lineNumber}:${location.columnNumber}` : undefined };
    }),
    ...(!options.types?.length || options.types.includes('pageerror') ? errors : []),
  ].filter(item => !options.textContains || item.text.includes(options.textContains));
  const selected = items.slice(-limit).map(item => ({ ...item, text: redactText(item.text) }));
  return { messages: selected, matched: items.length, truncated: items.length > limit, note: 'Messages since this server attached to the page (Playwright keeps the last 200); reload the page to capture startup logs.' };
}

// Playwright Request objects carry no stable id; number them per page as they are first listed.
const requestIds = new WeakMap<Request, number>();
let nextRequestId = 1;
const idOf = (request: Request) => {
  let id = requestIds.get(request);
  if (id === undefined) requestIds.set(request, id = nextRequestId++);
  return id;
};

// Playwright waits forever on an unanswered request or an unfinished body, so every such read is bounded.
// request.response() waits too: list and detail use existingResponse(), which is null until a response arrives.
function within<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout;
  return Promise.race([promise, new Promise<F>(resolve => { timer = setTimeout(resolve, ms, fallback); })]).finally(() => clearTimeout(timer));
}

// page.requests() keeps only about the last 100 requests, so record them from the moment the server sees the page.
const MAX_REQUESTS = 1_000;
const histories = new WeakMap<Page, { seen: Set<Request>; seeded: Promise<void> }>();

function keep(seen: Set<Request>, requests: Iterable<Request>) {
  for (const request of requests) seen.add(request);
  for (const oldest of seen) {
    if (seen.size <= MAX_REQUESTS) break;
    seen.delete(oldest);
  }
}

function isLocal(url: string): boolean {
  try {
    validateLocalUrl(url, true);
    return true;
  } catch {
    return false;
  }
}

export function recordRequests(page: Page) {
  let history = histories.get(page);
  if (history) return history;
  const seen = new Set<Request>();
  // Every tab is recorded, so skip remote-to-remote traffic: it must not surface if the tab later navigates to loopback.
  const wanted = (request: Request) => isLocal(page.url()) || isLocal(request.url());
  // Listen first, then seed with what Playwright already holds, so nothing falls between the two.
  page.on('request', request => { if (wanted(request)) keep(seen, [request]); });
  const seeded = page.requests().then(earlier => {
    const live = [...seen];
    seen.clear();
    keep(seen, [...earlier.filter(wanted), ...live]);
  }, () => undefined);
  histories.set(page, history = { seen, seeded });
  return history;
}

async function recordedRequests(page: Page): Promise<Request[]> {
  const { seen, seeded } = recordRequests(page);
  await seeded;
  // Ordering barrier only: the round trip delivers earlier request events, which the wait_network baseline relies on.
  // Its result is discarded: after Playwright collects old Request objects it returns new ones, which would duplicate rows.
  await page.requests();
  return [...seen];
}

/** Id of the request that loaded the current main-frame document, or 0. Chrome never finishes or fails an older document's requests. */
export async function documentRequestId(page: Page): Promise<number> {
  let current = 0;
  for (const request of await recordedRequests(page)) {
    // Number every request in order before comparing: ids are assigned on first use.
    const id = idOf(request);
    // A redirect hop or a 204/205 leaves the old document in place.
    // ponytail: a download navigation does too and would release its pending requests; check Content-Disposition if a game downloads by navigating.
    if (!request.isNavigationRequest() || request.redirectedTo()) continue;
    const status = request.existingResponse()?.status();
    if (status === undefined || status === 204 || status === 205) continue;
    // frame() throws for a navigation whose frame does not exist yet, which is never the main frame.
    try { if (request.frame() === page.mainFrame()) current = id; } catch { continue; }
  }
  return current;
}

export async function networkRequests(page: Page, options: RequestFilter): Promise<unknown> {
  const rows = (await recordedRequests(page)).map(request => {
    const response = request.existingResponse();
    const failure = request.failure()?.errorText;
    const timing = request.timing();
    return {
      id: idOf(request),
      method: request.method(),
      url: redactUrl(request.url()),
      resourceType: request.resourceType(),
      status: response?.status() ?? null,
      ...(failure ? { failure: failure.slice(0, 300) } : {}),
      ...(timing.responseEnd > 0 ? { durationMs: Math.round(timing.responseEnd) } : {}),
    };
  });
  return selectRequests(rows, options, `Requests since this server attached; the last ${MAX_REQUESTS} per page are kept.`);
}

type RequestRow = { url: string; resourceType: string; status: number | null; failure?: string };
type RequestFilter = { urlContains?: string | undefined; resourceType?: string | undefined; failedOnly?: boolean | undefined; limit?: number | undefined };

/** Filters request rows and keeps the newest `limit`; shared by the browser and native network tools. */
export function selectRequests<T extends RequestRow>(rows: T[], options: RequestFilter, note: string) {
  const limit = options.limit ?? 50;
  const matched = rows.filter(row => (!options.urlContains || row.url.includes(options.urlContains))
    && (!options.resourceType || row.resourceType === options.resourceType)
    && (!options.failedOnly || row.failure || (row.status ?? 0) >= 400));
  return { requests: matched.slice(-limit), matched: matched.length, truncated: matched.length > limit, note };
}

export async function networkRequest(page: Page, id: number, includeBody: boolean): Promise<unknown> {
  const request = (await recordedRequests(page)).find(candidate => requestIds.get(candidate) === id);
  if (!request) throw new InspectorError('REQUEST_NOT_FOUND', `Request ${id} not found; list requests again, older entries are dropped`);
  const response = request.existingResponse();
  const post = request.postData();
  let responseBody: { body: string; truncated: boolean } | { unavailable: string } | undefined;
  if (includeBody && response) {
    const type = response.headers()['content-type'] ?? '';
    responseBody = /json|text|javascript|xml|x-www-form-urlencoded/.test(type)
      ? await within(response.text().then(redactBody, () => ({ unavailable: 'BODY_EVICTED' })), 5_000, { unavailable: 'BODY_PENDING' })
      : { unavailable: `BINARY ${type.slice(0, 100)}` };
  }
  return {
    id,
    method: request.method(),
    url: redactUrl(request.url()),
    resourceType: request.resourceType(),
    requestHeaders: redactHeaders(await within(request.allHeaders().catch(() => request.headers()), 1_000, request.headers())),
    ...(includeBody && post ? { requestBody: redactBody(post) } : {}),
    ...(response ? { status: response.status(), statusText: response.statusText().slice(0, 200), responseHeaders: redactHeaders(await within(response.allHeaders().catch(() => response.headers()), 1_000, response.headers())) } : {}),
    ...(request.failure() ? { failure: request.failure()!.errorText.slice(0, 300) } : {}),
    ...(responseBody ? { responseBody } : {}),
    timing: request.timing(),
  };
}

export async function storage(page: Page, area: 'local' | 'session' | 'cookies', keyContains?: string, limit = 100): Promise<unknown> {
  if (area === 'cookies') {
    // A native (JSB) runtime has no browser context or cookie jar.
    if (typeof page.context !== 'function') return { area, available: false, reason: 'UNSUPPORTED_PUBLIC_API', entries: [], matched: 0, truncated: false };
    // Cookie values are always withheld; names and attributes are enough to debug expiry and scope.
    const cookies = (await page.context().cookies(page.url())).filter(cookie => !keyContains || cookie.name.includes(keyContains));
    return {
      area,
      entries: cookies.slice(0, limit).map(cookie => ({ name: cookie.name, value: REDACTED, domain: cookie.domain, path: cookie.path, expires: cookie.expires, httpOnly: cookie.httpOnly, secure: cookie.secure, sameSite: cookie.sameSite })),
      matched: cookies.length,
      truncated: cookies.length > limit,
    };
  }
  // Native (JSB) builds have localStorage only, backed by a SQLite file; there is no sessionStorage or cookie jar.
  const entries = await page.evaluate(store => {
    const target = store === 'local' ? localStorage : (globalThis as { sessionStorage?: Storage }).sessionStorage;
    if (!target) return null;
    const out: Array<[string, string]> = [];
    for (let index = 0; index < target.length && index < 5_000; index++) {
      const key = target.key(index);
      if (key !== null) out.push([key, String(target.getItem(key) ?? '').slice(0, 200_000)]);
    }
    return out;
  }, area);
  if (!entries) return { area, available: false, reason: 'UNSUPPORTED_PUBLIC_API', entries: [], matched: 0, truncated: false };
  const matched = entries.filter(([key]) => !keyContains || key.includes(keyContains));
  return {
    area,
    entries: matched.slice(0, limit).map(([key, value]) => {
      if (isSensitiveKey(key)) return { key, value: REDACTED, bytes: value.length };
      const { body, truncated } = redactBody(value);
      return { key, value: body.slice(0, MAX_TEXT), bytes: value.length, ...(truncated || body.length > MAX_TEXT ? { truncated: true } : {}) };
    }),
    matched: matched.length,
    truncated: matched.length > limit,
  };
}
