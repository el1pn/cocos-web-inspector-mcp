import type { Page, Request, WebSocket } from 'playwright-core';
import { fitsResponse } from './bridge.js';
import { InspectorError, validateLocalUrl } from './browser.js';

// Browser data tools (console, network, storage) run only behind --allow-browser-data.
// Redaction is best effort: secret-like keys, auth headers, cookie values, JWTs, and bearer tokens are masked; free text can still leak.
const REDACTED = '[redacted]';
const MAX_TEXT = 2_000;
const MAX_BODY = 20_000;
const sensitiveParts = ['token', 'cookie', 'authorization', 'password', 'passwd', 'passcode', 'passphrase', 'secret', 'credential', 'jwt', 'apikey', 'privatekey', 'accesskey', 'signingkey', 'authheader', 'signature', 'otp', 'pin'];
const sensitiveHeaders = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token']);

export function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z]/g, '');
  return sensitiveParts.some(part => part === 'pin' || part === 'otp' ? normalized === part : normalized.includes(part))
    || normalized.includes('bearer')
    || normalized.startsWith('session') && ['id', 'key', 'token'].some(part => normalized.includes(part));
}

// One pattern for `eyJ<5+>.<5+>.<5+>` rescans the rest of the word from every `eyJ`, which is quadratic on server frames.
// Take each dotted run once and test its segments instead.
function maskJwts(run: string): string {
  if (!run.includes('eyJ')) return run;
  const parts = run.split('.');
  const out: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!;
    const start = part.indexOf('eyJ');
    // 8 is `eyJ` plus 5.
    if (start >= 0 && part.length - start >= 8 && (parts[index + 1]?.length ?? 0) >= 5 && (parts[index + 2]?.length ?? 0) >= 5) {
      out.push(`${part.slice(0, start)}[redacted-jwt]`);
      index += 2;
    } else out.push(part);
  }
  return out.join('.');
}

export function redactText(text: string, limit = MAX_TEXT): string {
  return text
    .replace(/[\w.-]+/g, maskJwts)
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
  if (typeof value === 'string') return redactString(value, depth);
  if (!value || typeof value !== 'object') return value;
  if (depth > 20) return '[MaxDepth]';
  if (Array.isArray(value)) return value.slice(0, 500).map(item => redactJson(item, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 500).map(([key, item]) => [key, isSensitiveKey(key) ? REDACTED : redactJson(item, depth + 1)]));
}

// JSON is often stringified into a string field, where only parsing it again finds its secret keys.
function redactString(value: string, depth: number): string {
  const text = value.trim();
  if (text.startsWith('{') && text.endsWith('}') || text.startsWith('[') && text.endsWith(']')) {
    try {
      return JSON.stringify(redactJson(JSON.parse(text), depth + 1)).slice(0, MAX_TEXT);
    } catch { /* not JSON */ }
  }
  return maskPlain(value).slice(0, MAX_TEXT);
}

const FORM = /^[\w.%+-]+=[^&]*(&[\w.%+-]+=[^&]*)*$/;
const redactForm = (text: string) => text.split('&').map(pair => { const [key = '', ...rest] = pair.split('='); return isSensitiveKey(decodeURIComponent(key)) ? `${key}=${REDACTED}` : `${key}=${rest.join('=')}`; }).join('&');

function redactWhole(text: string): string {
  try {
    return JSON.stringify(redactJson(JSON.parse(text)));
  } catch {
    return FORM.test(text.trim()) ? redactForm(text) : redactText(text, Number.MAX_SAFE_INTEGER);
  }
}

/** Redacts a body: JSON by key, form data by field, anything else as text. */
export function redactBody(text: string): { body: string; truncated: boolean } {
  const body = redactWhole(text);
  return { body: body.slice(0, MAX_BODY), truncated: body.length > MAX_BODY };
}

// redactText consumes the value after any key, so in `msg: token=x` or `wss://host/?token=x` the inner pair is never seen.
// This pass consumes a value only after a secret key. Run it after redactText, which needs `Bearer` still in place.
function maskText(text: string): string {
  const masked = redactText(text, Number.MAX_SAFE_INTEGER);
  const pair = /(?<![\w-])([\w-]+)["']?\s*[=:]\s*["']?/g;
  const value = /[^&;\s"',}]+/y;
  let out = '';
  let last = 0;
  for (let match = pair.exec(masked); match; match = pair.exec(masked)) {
    if (!isSensitiveKey(match[1]!)) continue;
    value.lastIndex = pair.lastIndex;
    if (!value.test(masked)) continue;
    out += masked.slice(last, pair.lastIndex) + REDACTED;
    last = pair.lastIndex = value.lastIndex;
  }
  return out + masked.slice(last);
}

// True when a secret value that starts `text` goes on after its line: nothing is there yet, or brackets stay open.
const unclosed = (text: string) => !text || (text.match(/[{[]/g)?.length ?? 0) > (text.match(/[}\]]/g)?.length ?? 0);

function closingQuote(line: string, from: number, quote: string): number {
  for (let index = from; index < line.length; index++) {
    if (line[index] === '\\') index++;
    else if (line[index] === quote) return index;
  }
  return line.length;
}

// Values that maskText would cut short at a space or punctuation: header lines, quoted strings, and objects or arrays
// after a secret key. Run it first, because redactText consumes the opening bracket. `open`: later lines are secret too.
function maskLine(line: string): { masked: string; open: boolean } {
  const header = /^\s*([\w-]+)\s*:\s*/.exec(line);
  if (header && isSensitiveKey(header[1]!)) return { masked: header[0] + REDACTED, open: unclosed(line.slice(header[0].length)) };
  // Backslashes cover JSON escaped into a string. Each optional run of them ends in a quote, which keeps matching linear.
  const value = /(?<![\w-])([\w-]+)(?:\\*["'])?\s*(?:([=:])>?\s*)?(\\*)(["'{[]|$)/g;
  let out = '';
  let last = 0;
  for (let match = value.exec(line); match; match = value.exec(line)) {
    const [, key, separator, escape, mark] = match;
    if (!isSensitiveKey(key!)) continue;
    if (mark === '{' || mark === '[') return { masked: out + line.slice(last, value.lastIndex - 1) + REDACTED, open: unclosed(line.slice(value.lastIndex - 1)) };
    if (!separator) continue;
    if (!mark) return { masked: out + line.slice(last) + REDACTED, open: true };
    out += line.slice(last, value.lastIndex) + REDACTED;
    // An escaped quote has no reliable end, so the rest of the line goes.
    last = value.lastIndex = escape ? line.length : closingQuote(line, value.lastIndex, mark);
  }
  return { masked: out + line.slice(last), open: false };
}

/** Text that is not JSON; lines after an unfinished secret value are dropped. */
function maskPlain(text: string): string {
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    const { masked, open } = maskLine(line);
    lines.push(masked);
    if (open) break;
  }
  return maskText(lines.join('\n'));
}

// Plain JSON, or JSON behind a harmless prefix such as Socket.IO `42/namespace,[...]`; undefined for anything else.
function redactJsonMessage(text: string): string | undefined {
  const parsed = (source: string) => {
    try {
      return JSON.stringify(redactJson(JSON.parse(source)));
    } catch {
      return undefined;
    }
  };
  const whole = parsed(text);
  if (whole !== undefined) return whole;
  const start = text.search(/[[{]/);
  if (start <= 0) return undefined;
  const json = parsed(text.slice(start));
  if (json === undefined) return undefined;
  const prefix = text.slice(0, start);
  // In `token={...}` or `password [...]` the name before the JSON makes all of it secret.
  const name = /([\w-]+)["']?\s*[=:]?\s*$/.exec(prefix.slice(-100))?.[1];
  return name && isSensitiveKey(name) || maskPlain(prefix) !== prefix ? undefined : prefix + json;
}

// One protocol message: JSON as a whole, else each line on its own (NDJSON, STOMP headers and body).
function redactMessage(message: string, spend: () => void): string {
  // STOMP ends a frame with NUL, which JSON.parse rejects.
  const text = message.endsWith('\0') ? message.slice(0, -1) : message;
  const end = message.slice(text.length);
  const json = redactJsonMessage(text);
  if (json !== undefined) {
    spend();
    return json + end;
  }
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (!line) {
      lines.push(line);
      continue;
    }
    spend();
    const lineJson = redactJsonMessage(line);
    if (lineJson !== undefined) {
      lines.push(lineJson);
      continue;
    }
    const { masked, open } = maskLine(line);
    const plain = maskText(masked);
    lines.push(FORM.test(line.trim()) ? redactForm(plain) : plain);
    if (open) break;
  }
  return lines.join('\n') + end;
}

// Larger payloads are not scanned, and a cut payload would lose key-based masking, so they are dropped whole.
// ponytail: 1,000,000 chars; redact in a worker or with a streaming parser if a game needs bigger frames.
const MAX_FRAME_SOURCE = 1_000_000;
// Messages and non-JSON lines in one frame; each costs a failed parse or a scan, so millions would stall the server.
const MAX_MESSAGES = 1_000;

/** The one redactor for WebSocket frames, web and native: redacts the whole payload, then truncates. Never throws. */
export function redactFrame(payload: string | Buffer): string {
  let left = MAX_MESSAGES;
  const spend = () => { if (--left < 0) throw new RangeError('too many messages'); };
  try {
    if (typeof payload !== 'string') return `[binary ${payload.byteLength} bytes]`;
    if (payload.length > MAX_FRAME_SOURCE) return `[text ${payload.length} chars, too large to redact]`;
    // SignalR puts several JSON messages in one frame, separated by the record separator.
    const messages = payload.split('\x1e').map(part => /[^\s\0]/.test(part) ? redactMessage(part, spend) : part);
    // A slice keeps the whole redacted string alive, so return a copy; UTF-16 keeps a surrogate pair the cut split.
    return Buffer.from(maskText(messages.join('\x1e')).slice(0, MAX_TEXT), 'utf16le').toString('utf16le');
  } catch {
    if (left < 0) return `[text ${payload.length} chars, too many messages to redact]`;
    // Malformed percent escapes make form decoding throw; the raw payload must not be kept instead.
    return '[unredactable frame]';
  }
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

// Playwright Request and WebSocket objects carry no stable id; number them as they are first listed, in creation order.
const requestIds = new WeakMap<object, number>();
let nextRequestId = 1;
const idOf = (item: object) => {
  let id = requestIds.get(item);
  if (id === undefined) requestIds.set(item, id = nextRequestId++);
  return id;
};
// Orders requests against sockets. Requests from before the server attached have no entry and sort first.
const createdOrder = new WeakMap<object, number>();
let nextOrder = 1;

// Playwright waits forever on an unanswered request or an unfinished body, so every such read is bounded.
// request.response() waits too: list and detail use existingResponse(), which is null until a response arrives.
function within<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: NodeJS.Timeout;
  return Promise.race([promise, new Promise<F>(resolve => { timer = setTimeout(resolve, ms, fallback); })]).finally(() => clearTimeout(timer));
}

// page.requests() keeps only about the last 100 requests, so record them from the moment the server sees the page.
const MAX_REQUESTS = 1_000;
// Sockets have their own store, so a burst of requests never pushes out the game's long-lived connection.
const MAX_SOCKETS = 50;
const MAX_FRAMES = 50;
export type SocketFrame = { seq: number; direction: 'sent' | 'received'; at: number; data: string };
type SocketRecord = { url: string; startedAt: number; endedAt?: number; failure?: string; framesSeen: number; frames: SocketFrame[] };
type History = { seen: Set<Request>; sockets: Set<SocketRecord>; seeded: Promise<void> };
const histories = new WeakMap<Page, History>();
const isSocket = (item: Request | SocketRecord): item is SocketRecord => 'framesSeen' in item;
// Chrome answers the handshake with 101 before any frame; the public API reports no handshake status.
const socketStatus = (socket: SocketRecord) => socket.framesSeen ? 101 : null;
const withoutHash = (url: string) => url.split('#')[0]!;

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

function recordSocket(sockets: Set<SocketRecord>, socket: WebSocket) {
  const record: SocketRecord = { url: redactUrl(socket.url()), startedAt: Date.now(), framesSeen: 0, frames: [] };
  createdOrder.set(record, nextOrder++);
  sockets.add(record);
  if (sockets.size > MAX_SOCKETS) sockets.delete([...sockets].find(other => other !== record && other.endedAt) ?? sockets.values().next().value!);
  const frame = (direction: SocketFrame['direction']) => ({ payload }: { payload: string | Buffer }) => {
    record.frames.push({ seq: ++record.framesSeen, direction, at: Date.now(), data: redactFrame(payload) });
    if (record.frames.length > MAX_FRAMES) record.frames.shift();
  };
  socket.on('framesent', frame('sent'));
  socket.on('framereceived', frame('received'));
  socket.on('socketerror', error => { record.failure = maskText(String(error)).slice(0, 300); });
  socket.on('close', () => { record.endedAt ??= Date.now(); });
}

export function recordRequests(page: Page) {
  let history = histories.get(page);
  if (history) return history;
  const seen = new Set<Request>();
  const sockets = new Set<SocketRecord>();
  let navigation: Request | undefined;
  // Every tab is recorded, so skip remote-to-remote traffic: it must not surface if the tab later navigates to loopback.
  const wanted = (request: Request) => isLocal(page.url()) || isLocal(request.url());
  // Listen first, then seed with what Playwright already holds, so nothing falls between the two.
  page.on('request', request => {
    if (wanted(request)) {
      createdOrder.set(request, nextOrder++);
      keep(seen, [request]);
    }
    // frame() throws for a navigation whose frame does not exist yet, which is never the main frame.
    try { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) navigation = request; } catch { /* not the main frame */ }
  });
  // ws: URLs are never loopback page URLs, so the page that opens the socket decides.
  page.on('websocket', socket => { if (isLocal(page.url())) recordSocket(sockets, socket); });
  page.on('framenavigated', frame => {
    if (frame !== page.mainFrame()) return;
    // A new document drops its sockets without a 'close' event; a hash change or pushState keeps them.
    // ponytail: a document that arrives without a request (bfcache, data:, about:blank) leaves old sockets listed as open; follow CDP loaderId if that matters.
    const url = frame.url();
    if (!url.startsWith('chrome-error:')) {
      if (!navigation || withoutHash(url) !== withoutHash(navigation.url())) return;
      // A 204/205 leaves the old document in place.
      const status = navigation.existingResponse()?.status();
      if (status === 204 || status === 205) return;
    }
    navigation = undefined;
    for (const socket of sockets) socket.endedAt ??= Date.now();
  });
  const seeded = page.requests().then(earlier => {
    const live = [...seen];
    seen.clear();
    keep(seen, [...earlier.filter(wanted), ...live]);
  }, () => undefined);
  histories.set(page, history = { seen, sockets, seeded });
  return history;
}

/** Requests and sockets in creation order, all numbered. */
async function recorded(page: Page): Promise<Array<Request | SocketRecord>> {
  const { seen, sockets, seeded } = recordRequests(page);
  await seeded;
  // Ordering barrier only: the round trip delivers earlier request events, which the wait_network baseline relies on.
  // Its result is discarded: after Playwright collects old Request objects it returns new ones, which would duplicate rows.
  await page.requests();
  const items = [...seen, ...sockets].sort((left, right) => (createdOrder.get(left) ?? 0) - (createdOrder.get(right) ?? 0));
  items.forEach(idOf);
  return items;
}

/** Recorded sockets with their redacted frames; seq is the framesSeen value when the frame arrived. */
export async function recordedSockets(page: Page): Promise<Array<{ id: number; url: string; framesSeen: number; frames: SocketFrame[] }>> {
  return (await recorded(page)).filter(isSocket).map(socket => ({ id: idOf(socket), url: socket.url, framesSeen: socket.framesSeen, frames: socket.frames.map(frame => ({ ...frame })) }));
}

/** Id of the request that loaded the current main-frame document, or 0. Chrome never finishes or fails an older document's requests. */
export async function documentRequestId(page: Page): Promise<number> {
  let current = 0;
  for (const request of await recorded(page)) {
    if (isSocket(request)) continue;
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
  const rows = (await recorded(page)).map(request => {
    if (isSocket(request)) {
      return {
        id: idOf(request),
        method: 'GET',
        url: request.url,
        resourceType: 'websocket',
        status: socketStatus(request),
        ...(request.failure ? { failure: request.failure } : {}),
        ...(request.endedAt ? { durationMs: request.endedAt - request.startedAt } : {}),
        frames: request.framesSeen,
      };
    }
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
  return selectRequests(rows, options, `Requests and WebSockets since this server attached; the last ${MAX_REQUESTS} requests and ${MAX_SOCKETS} sockets per page are kept.`);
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

type DetailEntry = {
  method: string; url: string; kind: string; startedAt: number; endedAt?: number | undefined; status?: number | null | undefined; failure?: unknown; closeCode?: number | null | undefined;
  requestHeaders?: Record<string, string> | undefined; requestBody?: string | undefined; responseHeaders?: Record<string, string> | undefined; responseBody?: string | undefined;
  framesSeen?: number | undefined; frames?: Array<{ direction: string; at: number; data: string }> | undefined;
};

/**
 * One captured XHR or WebSocket as cocos_network_request returns it, held under the response ceiling.
 * url and frame data must already be redacted; headers and bodies are redacted here.
 */
export function requestDetail(id: number, entry: DetailEntry, includeBody: boolean): Record<string, unknown> {
  const frames = entry.kind === 'websocket' && includeBody ? (entry.frames ?? []).map(frame => ({ direction: frame.direction, at: new Date(frame.at).toISOString(), data: frame.data })) : undefined;
  const build = (bodies: boolean, shown: typeof frames): Record<string, unknown> => ({
    id,
    method: entry.method,
    url: entry.url,
    resourceType: entry.kind,
    ...(entry.requestHeaders ? { requestHeaders: redactHeaders(entry.requestHeaders) } : {}),
    ...(bodies && entry.requestBody ? { requestBody: redactBody(entry.requestBody) } : {}),
    status: entry.status ?? null,
    ...(entry.responseHeaders ? { responseHeaders: redactHeaders(entry.responseHeaders) } : {}),
    ...(entry.failure ? { failure: String(entry.failure).slice(0, 300) } : {}),
    ...(entry.closeCode ? { closeCode: entry.closeCode } : {}),
    ...(bodies && entry.responseBody ? { responseBody: redactBody(entry.responseBody) } : {}),
    ...(entry.kind === 'websocket' ? { framesSeen: entry.framesSeen, ...(shown ? { frames: shown } : {}) } : {}),
    timing: { startedAt: new Date(entry.startedAt).toISOString(), ...(entry.endedAt ? { durationMs: entry.endedAt - entry.startedAt } : {}) },
  });
  // These results skip runBridge, so enforce the response ceiling here: drop the oldest frames, then the bodies.
  let result = build(includeBody, frames);
  while (frames?.length && !fitsResponse(result)) {
    frames.splice(0, Math.max(1, Math.ceil(frames.length / 4)));
    result = { ...build(includeBody, frames), framesDropped: true };
  }
  return fitsResponse(result) ? result : { ...build(false, undefined), truncated: true, truncationReasons: ['RESPONSE_LIMIT'] };
}

export async function networkRequest(page: Page, id: number, includeBody: boolean): Promise<unknown> {
  const request = (await recorded(page)).find(candidate => requestIds.get(candidate) === id);
  if (!request) throw new InspectorError('REQUEST_NOT_FOUND', `Request ${id} not found; list requests again, older entries are dropped`);
  if (isSocket(request)) return requestDetail(id, { ...request, method: 'GET', kind: 'websocket', status: socketStatus(request) }, includeBody);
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
