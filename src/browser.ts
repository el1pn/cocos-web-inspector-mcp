import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

const LOOPBACK_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:']);
const PAGE_PROTOCOLS = new Set(['http:', 'https:']);

export type InspectorErrorCode =
  | 'CDP_UNAVAILABLE'
  | 'NO_LOCAL_PAGE'
  | 'MULTIPLE_PAGES'
  | 'PAGE_NOT_FOUND'
  | 'COCOS_NOT_FOUND'
  | 'SCENE_NOT_READY'
  | 'NODE_NOT_FOUND'
  | 'COMPONENT_NOT_FOUND'
  | 'AMBIGUOUS_COMPONENT'
  | 'AMBIGUOUS_NODE'
  | 'MUTATION_DISABLED'
  | 'INVALID_MUTATION'
  | 'OUTPUT_TRUNCATED'
  | 'REQUEST_NOT_FOUND'
  | 'BROWSER_DATA_DISABLED'
  | 'EVALUATE_TIMEOUT'
  | 'BASELINE_DISABLED'
  | 'BASELINE_EXISTS'
  | 'BASELINE_ERROR';

export class InspectorError extends Error {
  constructor(readonly code: InspectorErrorCode, message: string) {
    super(message);
    this.name = 'InspectorError';
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1') return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return !!match && match.slice(1).every(part => Number(part) <= 255) && match[1] === '127';
}

function parseUrl(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw new Error('Invalid URL');
  }
}

export function validateLocalUrl(raw: string, page = false): URL {
  const url = parseUrl(raw);
  const protocols = page ? PAGE_PROTOCOLS : LOOPBACK_PROTOCOLS;
  if (!protocols.has(url.protocol)) throw new Error(`Unsupported ${page ? 'page' : 'CDP'} URL protocol`);
  if (url.username || url.password) throw new Error('URL credentials are not allowed');
  if (!page && (url.search || url.hash)) throw new Error('CDP URL query and fragment are not allowed');
  if (!isLoopbackHostname(url.hostname)) throw new Error('Only localhost targets are allowed');
  return url;
}

export function validateWebPageUrl(raw: string): URL {
  const url = parseUrl(raw);
  if (!PAGE_PROTOCOLS.has(url.protocol)) throw new Error('Unsupported page URL protocol');
  if (url.username || url.password) throw new Error('URL credentials are not allowed');
  return url;
}

export function sanitizeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString().slice(0, 2_000);
  } catch {
    return '<invalid-url>';
  }
}

export class BrowserConnection {
  #browser: Browser | undefined;
  #connecting: Promise<Browser> | undefined;
  #closed = false;
  /** Called once for every page of a connection, open ones and later ones, popups included. */
  onPage?: (page: Page) => void;

  constructor(
    private endpoint: string,
    private readonly timeout = 10_000,
    private readonly connectOverCDP: (endpoint: string, options: { timeout: number; noDefaults?: boolean }) => Promise<Browser> =
      (target, options) => chromium.connectOverCDP(target, options),
  ) {
    validateLocalUrl(endpoint);
  }

  async pages(): Promise<Page[]> {
    return this.#pages(url => validateLocalUrl(url, true));
  }

  async page(pageUrl?: string): Promise<Page> {
    return this.#selectPage(await this.pages(), pageUrl, true);
  }

  async webPages(): Promise<Page[]> {
    return this.#pages(validateWebPageUrl);
  }

  async #pages(validate: (url: string) => URL): Promise<Page[]> {
    if (this.#closed) throw new Error('Browser connection is closed');
    const browser = await this.#connect();
    if (this.#closed) throw new Error('Browser connection is closed');
    return browser.contexts().flatMap(context => context.pages()).filter(candidate => {
      try {
        validate(candidate.url());
        return true;
      } catch {
        return false;
      }
    });
  }

  async webPage(pageUrl?: string): Promise<Page> {
    return this.#selectPage(await this.webPages(), pageUrl, false);
  }

  #selectPage(pages: Page[], pageUrl: string | undefined, local: boolean): Page {
    if (pageUrl) {
      const wantedUrl = local ? validateLocalUrl(pageUrl, true) : validateWebPageUrl(pageUrl);
      const wanted = wantedUrl.href;
      let selected = pages.filter(candidate => new URL(candidate.url()).href === wanted);
      // A pageUrl without query and fragment selects the open page that differs only by them, when that is unambiguous.
      if (selected.length === 0 && !wantedUrl.search && !wantedUrl.hash) {
        selected = pages.filter(candidate => { const url = new URL(candidate.url()); return url.origin + url.pathname === wantedUrl.origin + wantedUrl.pathname; });
        if (selected.length > 1) selected = [];
      }
      if (selected.length === 0) {
        const open = pages.slice(0, 10).map(candidate => sanitizeUrl(candidate.url())).join(', ');
        throw new InspectorError('PAGE_NOT_FOUND', `${local ? 'Local p' : 'P'}age not found: ${sanitizeUrl(pageUrl)} (pageUrl must equal the full open page URL including query and fragment, or omit both when only one open page has that path; open pages, shown without them: ${open || 'none'})`);
      }
      if (selected.length > 1) throw new InspectorError('MULTIPLE_PAGES', `Multiple ${local ? 'localhost ' : ''}pages match pageUrl: ${sanitizeUrl(pageUrl)}; close duplicate tabs or use a separate Chromium profile`);
      return selected[0]!;
    }
    if (pages.length === 0) throw new InspectorError('NO_LOCAL_PAGE', `No ${local ? 'localhost ' : ''}HTTP(S) page is attached to Chromium`);
    if (pages.length > 1) {
      const choices = pages.slice(0, 10).map(candidate => sanitizeUrl(candidate.url())).join(', ');
      throw new InspectorError('MULTIPLE_PAGES', `Multiple ${local ? 'localhost ' : ''}pages found; pass pageUrl: ${choices}`);
    }
    return pages[0]!;
  }

  // Points a not-yet-connected or idle connection at another loopback endpoint and drops the old CDP session.
  async setEndpoint(endpoint: string): Promise<void> {
    validateLocalUrl(endpoint);
    if (endpoint === this.endpoint) return;
    this.endpoint = endpoint;
    const pending = this.#connecting;
    await pending?.catch(() => undefined);
    const stale = this.#browser;
    this.#browser = undefined;
    await stale?.close().catch(() => {});
  }

  async newPage(): Promise<Page> {
    const browser = await this.#connect();
    let context = browser.contexts()[0];
    if (!context) this.#watch(context = await browser.newContext());
    return context.newPage();
  }

  #watch(context: BrowserContext): void {
    const { onPage } = this;
    if (!onPage) return;
    context.pages().forEach(page => onPage(page));
    context.on('page', onPage);
  }

  async close(): Promise<void> {
    this.#closed = true;
    const current = this.#browser;
    const connecting = this.#connecting;
    this.#browser = undefined;
    const pending = await connecting?.catch(() => undefined);
    if (this.#browser === pending) this.#browser = undefined;
    await Promise.all([...new Set([current, pending].filter((browser): browser is Browser => !!browser))].map(browser => browser.close()));
  }

  async #connect(): Promise<Browser> {
    if (this.#closed) throw new Error('Browser connection is closed');
    if (this.#browser?.isConnected()) return this.#browser;
    if (this.#connecting) return this.#connecting;

    // noDefaults skips Browser.setDownloadBehavior and media overrides, which embedded CDP hosts reject and which would alter a shared browser.
    const options = { timeout: this.timeout, noDefaults: true };
    const connecting = this.connectOverCDP(this.endpoint, options).catch(error => {
      // A second Chromium on a taken IPv4 port may bind only [::1].
      const url = new URL(this.endpoint);
      if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !/\b404\b|ECONNREFUSED/.test(String(error?.message))) throw error;
      url.hostname = '[::1]';
      return this.connectOverCDP(url.toString().replace(/\/$/, ''), options).catch(() => { throw error; });
    }).then(async browser => {
      if (this.#closed) {
        await browser.close();
        throw new Error('Browser connection is closed');
      }
      this.#browser = browser;
      if (this.onPage) browser.contexts().forEach(context => this.#watch(context));
      browser.on('disconnected', () => {
        if (this.#browser === browser) this.#browser = undefined;
      });
      return browser;
    }).catch(error => {
      if (error instanceof InspectorError || error instanceof Error && error.message === 'connect failed') throw error;
      const message = error instanceof Error ? error.message : 'unknown error';
      const hint = /\b404\b/.test(message)
        ? '; port is likely held by Chrome built-in remote debugging (chrome://inspect/#remote-debugging), which has no /json/version: turn it off or use another port, check with lsof -nP -iTCP:<port> -sTCP:LISTEN'
        : '';
      const launch = /ECONNREFUSED/.test(message) ? '; no Chromium is listening there: run `npx --yes cocos-web-inspector-mcp launch <game-url>` (or call cocos_open_page when it is available), start one with --remote-debugging-port=<port> --user-data-dir=<dir>, or point the server at the right port with --cdp-endpoint / COCOS_CDP_ENDPOINT' : '';
      const nonStandard = /Browser context management is not supported|Browser\.setDownloadBehavior/.test(message) ? '; the endpoint is not a standard Chromium remote-debugging browser (an embedded or custom CDP host): start a dedicated Chromium with --remote-debugging-port=<port> --user-data-dir=<dir> or run `npx --yes cocos-web-inspector-mcp launch <game-url>`, then pass --cdp-endpoint' : '';
      throw new InspectorError('CDP_UNAVAILABLE', `Unable to connect to Chromium CDP at ${sanitizeUrl(this.endpoint)}: ${message}${hint}${launch}${nonStandard}`);
    });
    this.#connecting = connecting;
    try {
      return await connecting;
    } finally {
      if (this.#connecting === connecting) this.#connecting = undefined;
    }
  }
}
