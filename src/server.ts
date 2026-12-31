import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Page } from 'playwright-core';
import { z } from 'zod';
import { BrowserConnection, InspectorError, sanitizeUrl, validateWebPageUrl } from './browser.js';
import type { ChromeLauncher } from './chrome.js';
import { BaselineStore, baselineName, compareWithBaseline, saveBaseline, wholePixels, type CompareOptions, type CompareOutcome, type Grab } from './baseline.js';
import { BudgetExpired, nativeCaptureNode, nativeCaptureScreen, nativeClick,nativeConsoleMessages, nativeDrag, nativeImage, nativeNetworkRequest, nativeNetworkRequests, nativePressKey, nativeSocketFrames, nativeTypeText, type NativeConnection } from './native.js';
import { decodePng, fitImage, type Image } from './png.js';
import { RecordingManager } from './recording.js';
import { logToolCalls } from './call-log.js';
import { consoleMessages, documentRequestId, networkRequest, networkRequests, pageSnapshot, recordedSockets, recordRequests, redactText, storage } from './browser-data.js';
import { captureClip, captureNode, clickNode, devicePresetNames, dragNode, emulateDevice, fitsImage, fitsResponse, inspectCocosPage, networkProfileNames, keyPattern, pressKey, RESPONSE_CEILING, runBridge, sceneDeadline, screenClip, typeText, visibleClip, type BridgeRequest, type Clip } from './bridge.js';

const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
// Agents send "" for unused optional fields; treat it as omitted.
const blank = <T extends z.ZodType>(schema: T) => z.preprocess(value => value === '' ? undefined : value, schema.optional());
// Keys agents guess, mapped to the real keys they probably meant. Applied only for tools whose schema has the real key.
const keyGuesses: Record<string, string[]> = {
  level: ['types'], type: ['types'], activeOnly: ['active'], value: ['equals'], property: ['key'], propertyPath: ['key'], depth: ['maxDepth'],
  component: ['componentType', 'componentUuid'],
};
const componentUuidOnly = 'only componentUuid is accepted; list it with cocos_get_components';
// Strict object whose unknown-key error also lists the accepted keys, likely intended keys, and per-tool hints.
const obj = <T extends z.ZodRawShape>(shape: T, hints: Record<string, string> = {}) => z.object(shape, { error: issue => {
  if (issue.code !== 'unrecognized_keys') return undefined;
  const advice = issue.keys.flatMap(key => {
    const maybe = (keyGuesses[key] ?? []).filter(real => real in shape);
    return hints[key] ? [`${key}: ${hints[key]}`] : maybe.length ? [`${key}: did you mean ${maybe.join(' or ')}`] : [];
  });
  return `Unrecognized key(s): ${issue.keys.join(', ')}; accepted: ${Object.keys(shape).join(', ')}${advice.length ? `; ${advice.join('; ')}` : ''}`;
} }).strict();
const pageUrl = blank(z.url());
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const temporaryMutation = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const runtimeMutation = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const finiteNumber = z.number().finite().min(-1_000_000).max(1_000_000);
const matchValueSchema = z.union([z.boolean(), finiteNumber, z.string().max(2_000), z.null()]);
const matchFields = { equals: matchValueSchema.optional(), notEquals: matchValueSchema.optional(), matches: z.string().min(1).max(200).optional() };
const vector3 = z.object({ x: finiteNumber, y: finiteNumber, z: finiteNumber }).strict();
const quaternion = z.object({ x: finiteNumber, y: finiteNumber, z: finiteNumber, w: finiteNumber }).strict();
const propertyValue = z.union([
  z.boolean(),
  finiteNumber,
  z.string().max(2_000),
  z.object({ x: finiteNumber, y: finiteNumber }).strict(),
  vector3,
  z.object({ x: finiteNumber, y: finiteNumber, z: finiteNumber, w: finiteNumber }).strict(),
  z.object({ width: finiteNumber, height: finiteNumber }).strict(),
  z.object({ r: finiteNumber, g: finiteNumber, b: finiteNumber, a: finiteNumber }).strict(),
]);

// Every node tool takes uuid or path. Paths survive reloads but are not unique, so a path must match exactly one node.
const target = { uuid: blank(z.string().min(1).max(200)), path: blank(z.string().min(1).max(10_000)) };
const oneTarget = (value: { uuid?: string | undefined; path?: string | undefined }) => (value.uuid === undefined) !== (value.path === undefined);
const oneTargetMessage = { error: (issue: { input?: unknown }) => (issue.input as Target | undefined)?.uuid === undefined && (issue.input as Target | undefined)?.path === undefined ? 'Provide uuid or path of the NODE; componentUuid and componentType only pick a component on that node and never replace the target' : 'Provide uuid or path, not both' };
type Target = { pageUrl?: string | undefined; uuid?: string | undefined; path?: string | undefined };

// A baseline ignores these: a node's visible rectangle, or a fixed one in viewport pixels.
const maskCoordinate = z.number().finite().min(-20_000).max(20_000).optional();
const maskExtent = z.number().finite().gt(0).max(20_000).optional();
const masks = z.array(obj({ ...target, x: maskCoordinate, y: maskCoordinate, width: maskExtent, height: maskExtent }).refine(mask => {
  const sides = [mask.x, mask.y, mask.width, mask.height].filter(value => value !== undefined).length;
  return sides === 0 ? oneTarget(mask) : sides === 4 && mask.uuid === undefined && mask.path === undefined;
}, 'Each mask is one of {uuid}, {path}, or {x, y, width, height}')).max(20).optional();
type Mask = NonNullable<z.infer<typeof masks>>[number];
const shotFields = { name: z.string().regex(baselineName, 'Use 1-100 letters, digits, dots, underscores, or hyphens, starting with a letter or digit'), ...target, masks };
const compareFields = { threshold: z.number().min(0).max(1).optional(), maxDiffRatio: z.number().min(0).max(1).optional(), timeoutMs: z.number().int().min(100).max(30_000).optional() };
const atMostOneTarget = (value: { uuid?: string | undefined; path?: string | undefined }) => !(value.uuid && value.path);
type ShotInput = Target & { name: string; masks?: Mask[] | undefined };

async function resolveUuid(page: Page, input: Target, timeoutMs?: number): Promise<string> {
  if (input.uuid) return input.uuid;
  const found = await runBridge(page, { action: 'findNode', path: input.path, limit: 10 }, timeoutMs) as { matches?: Array<{ uuid: string }>; truncated?: boolean };
  const matches = found.matches ?? [];
  if (matches.length === 0) throw new Error(found.truncated ? 'Node not found within traversal limit' : 'Node not found');
  if (matches.length > 1) throw new InspectorError('AMBIGUOUS_NODE', `Path matches ${found.truncated ? 'more than 10' : matches.length} nodes; pass one uuid: ${matches.map(match => match.uuid).join(', ')}`);
  if (found.truncated) throw new InspectorError('AMBIGUOUS_NODE', 'Path lookup exceeded the traversal limit; pass a node uuid');
  return matches[0]!.uuid;
}

// Find the one active node whose Label or RichText shows exactly this text. Hidden duplicates (a closed popup) are ignored; two visible ones are refused, never guessed.
async function resolveText(page: Page, text: string): Promise<string> {
  const found = await runBridge(page, { action: 'findNode', text, limit: 50 }) as { matches?: Array<{ uuid: string; path: string; activeInHierarchy: boolean }>; truncated?: boolean };
  const shown = (found.matches ?? []).filter(match => match.activeInHierarchy);
  if (shown.length === 0) throw new Error(`Node not found with text "${text.slice(0, 100)}"`);
  if (shown.length > 1 || found.truncated) throw new InspectorError('AMBIGUOUS_NODE', `Text "${text.slice(0, 100)}" shows on ${found.truncated ? 'more than 50' : shown.length} nodes; pass one uuid or path: ${shown.slice(0, 10).map(match => `${match.uuid} ${match.path}`).join(', ')}`);
  return shown[0]!.uuid;
}

// Agents pass "true" or "8000" for a boolean or number property: compare primitives of different types by their string form.
const looseEquals = (value: unknown, expected: unknown) => value === expected
  || ['string', 'number', 'boolean'].includes(typeof value) && ['string', 'number', 'boolean'].includes(typeof expected) && String(value) === String(expected);

type Matcher = { equals?: boolean | number | string | null | undefined; notEquals?: boolean | number | string | null | undefined; matches?: string | undefined };
const matcherCount = (m: Matcher) => [m.equals, m.notEquals, m.matches].filter(value => value !== undefined).length;
const oneMatcher = (m: Matcher) => matcherCount(m) === 1;
const oneMatcherMessage = 'Provide exactly one of equals, notEquals, or matches';
const validRegex = (m: Matcher) => { try { if (m.matches !== undefined) new RegExp(m.matches); return true; } catch { return false; } };
// Only primitives can match: an object or missing value never equals, differs from, or matches anything, so a wait keeps polling.
const isPrimitive = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value) || value === null;
const matchValue = (value: unknown, m: Matcher): boolean => {
  if (m.notEquals !== undefined) return isPrimitive(value) && !looseEquals(value, m.notEquals);
  // ponytail: JS RegExp on a bounded value and a 200-char pattern; a pathological pattern can stall this process, swap for an RE2 engine if agents are untrusted.
  if (m.matches !== undefined) return ['string', 'number', 'boolean'].includes(typeof value) && new RegExp(m.matches).test(String(value));
  return looseEquals(value, m.equals);
};

// Pass/fail thresholds for a frame profile, so CI-style flows get a verdict instead of numbers to eyeball.
const budgetSchema = obj({ minFps: z.number().min(1).max(240).optional(), maxP95Ms: z.number().min(1).max(1_000).optional(), maxFrameMs: z.number().min(1).max(10_000).optional(), maxDrawCalls: z.number().int().min(1).max(100_000).optional(), maxSpikes: z.number().int().min(0).max(600).optional() });
type Budget = z.infer<typeof budgetSchema>;
function checkBudget(profile: any, budget: Budget): { passed: boolean; violations: string[] } {
  const violations: string[] = [];
  if (!profile?.sampled) return { passed: false, violations: [`no frames sampled${profile?.reason ? `: ${profile.reason}` : ''}`] };
  const over = (label: string, actual: number | undefined, limit: number | undefined, lower = false) => {
    if (limit === undefined) return;
    if (actual === undefined) violations.push(`${label} unavailable on this runtime`);
    else if (lower ? actual < limit : actual > limit) violations.push(`${label} ${actual} ${lower ? 'below' : 'above'} ${limit}`);
  };
  over('fps', profile.fps, budget.minFps, true);
  over('p95 frame ms', profile.frameMs?.p95, budget.maxP95Ms);
  over('max frame ms', profile.frameMs?.max, budget.maxFrameMs);
  over('max draw calls', profile.drawCalls?.max, budget.maxDrawCalls);
  over('spikes', profile.spikes, budget.maxSpikes);
  return { passed: violations.length === 0, violations };
}

// Playwright's history and console reads have no time limit of their own: a blocked page must not outlast the step.
async function answerWithin<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(reject, ms, new BudgetExpired(`No answer from the page within ${ms} ms`)); })]);
  } finally {
    clearTimeout(timer);
  }
}

function response(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data as Record<string, unknown>,
  };
}

type Shot = { captured: boolean; reason?: string; mimeType?: string; data?: string; width?: number; height?: number; scale?: number };
type ImageBlock = { type: 'image'; data: string; mimeType: string };

// Screenshots reach the model as MCP image blocks; base64 inside JSON text is only characters to it.
// Only the screenshot call sites use this: other results may carry game data shaped like a shot.
function takeImage({ data, ...meta }: Shot, images: ImageBlock[]) {
  if (data) images.push({ type: 'image', data, mimeType: meta.mimeType! });
  return meta;
}

// structuredContent is dropped with images: clients that prefer it would never show them.
const withImages = (result: ReturnType<typeof response>, images: ImageBlock[]) => images.length ? { content: [...result.content, ...images] } : result;

function failure(error: unknown) {
  if (error instanceof InspectorError) return { ...response({ code: error.code, message: error.message }), isError: true };
  const raw = error instanceof Error ? error.message : 'Inspector request failed';
  // Playwright wraps in-page errors as "page.evaluate: Error: <message>\n<stack>".
  const message = raw.replace(/^page\.evaluate: (?:Error: )?/, '').split('\n')[0]!;
  const code = message === 'Cocos Creator 2.x/3.x runtime not found' ? 'COCOS_NOT_FOUND'
    : message.startsWith('Unsupported on Cocos 2.x') ? 'UNSUPPORTED_ENGINE_VERSION'
    : message.startsWith('Active Cocos scene not found') ? 'SCENE_NOT_READY'
      : message.startsWith('Node not found') ? 'NODE_NOT_FOUND'
        : message.startsWith('Component not found') ? 'COMPONENT_NOT_FOUND'
          : message.startsWith('Ambiguous component type') ? 'AMBIGUOUS_COMPONENT'
            : message.startsWith('Invalid mutation') ? 'INVALID_MUTATION'
            : 'CDP_UNAVAILABLE';
  return { ...response({ code, message }), isError: true };
}

export function createServer(browser: BrowserConnection | NativeConnection, options: { baselineDir?: string; allowRuntimeMutation?: boolean; allowBrowserData?: boolean; allowWebPages?: boolean; allowMethodCall?: boolean; allowRecording?: boolean; launcher?: ChromeLauncher; native?: boolean; logFile?: string; recordingDir?: string } = {}): McpServer {
  const server = new McpServer({ name: 'cocos-web-inspector-mcp', version });
  const recording = new RecordingManager(!!options.native, options.recordingDir);
  const closeServer = server.close.bind(server);
  server.close = async () => { await recording.close(); await closeServer(); };
  if (options.logFile) logToolCalls(server, options.logFile);
  // A native (JSB) runtime has no page: screenshots and device emulation need a browser,
  // the DOM overlays draw nothing, the 2D batcher runs in C++ where analyze_batches cannot observe it,
  // and game.step renders outside the native frame loop, which crashed a 3.8.8 Android build in the GFX pipeline.
  const web = !options.native;
  // Only where cocos_emulate_device is registered.
  const reloadHint = web && options.allowRuntimeMutation ? ' cocos_emulate_device {"reload": true}' : '';
  const imageBaselines = options.baselineDir ? new BaselineStore(options.baselineDir, web ? `web-${process.platform}` : 'android') : undefined;
  if (web && options.allowBrowserData) (browser as BrowserConnection).onPage = recordRequests;
  const pageIds = new WeakMap<object, number>();
  const baselines = new Map<string, { snapshot: any; revision: number }>();
  let nextPageId = 1;
  let revision = 0;
  const pageId = (page: object) => {
    let id = pageIds.get(page);
    if (id === undefined) { id = nextPageId++; pageIds.set(page, id); }
    return id;
  };
  const observeChanges = async (input: Target & { reset?: boolean | undefined; maxDepth?: number | undefined; maxNodes?: number | undefined }) => {
    try {
      const page = await browser.page(input.pageUrl);
      const uuid = input.uuid ?? (input.path ? await resolveUuid(page, input) : undefined);
      const snapshot = JSON.parse(JSON.stringify(await runBridge(page, { action: 'semanticSnapshot', uuid, maxDepth: input.maxDepth, maxNodes: input.maxNodes }))) as any;
      const selector = input.uuid ? `uuid:${input.uuid}` : input.path ? `path:${input.path}` : 'scene';
      const key = JSON.stringify([pageId(page), page.url(), snapshot.documentId ?? null, selector, input.maxDepth ?? 6, input.maxNodes ?? 500]);
      const prior = baselines.get(key);
      if (input.reset) baselines.delete(key);
      const baseline = input.reset ? undefined : prior;
      const full = (reason: string) => {
        const next = { snapshot, revision: ++revision };
        baselines.delete(key);
        baselines.set(key, next);
        while (baselines.size > 32) baselines.delete(baselines.keys().next().value!);
        return { mode: 'full', reason, revision: next.revision, snapshot };
      };
      if (!baseline) return response(full(input.reset ? 'RESET' : 'BASELINE_MISSING'));
      baselines.delete(key);
      baselines.set(key, baseline);
      const before = new Map((baseline.snapshot.nodes ?? []).map((node: any) => [node.uuid, node]));
      const after = new Map((snapshot.nodes ?? []).map((node: any) => [node.uuid, node]));
      const nodes = [...after.values()] as any[];
      const added = nodes.filter(node => !before.has(node.uuid));
      const removed = [...before.keys()].filter(uuid => !after.has(uuid));
      const changed = nodes.flatMap(node => {
        const old: any = before.get(node.uuid);
        if (!old) return [];
        const changes = Object.fromEntries([...new Set([...Object.keys(old), ...Object.keys(node)])]
          .filter(field => field !== 'uuid' && JSON.stringify(node[field]) !== JSON.stringify(old[field]))
          .map(field => [field, field in node ? node[field] : null]));
        return Object.keys(changes).length ? [{ uuid: node.uuid, changes }] : [];
      });
      const metadataChanged = JSON.stringify({ truncated: snapshot.truncated, truncationReasons: snapshot.truncationReasons }) !== JSON.stringify({ truncated: baseline.snapshot.truncated, truncationReasons: baseline.snapshot.truncationReasons });
      if (!added.length && !removed.length && !changed.length && !metadataChanged) return response({ mode: 'unchanged', revision: baseline.revision });
      if (metadataChanged) return response(full('TRUNCATION_CHANGED'));
      const delta = { added, removed, changed };
      const deltaResult = { mode: 'delta', revision: revision + 1, delta };
      if (JSON.stringify(delta).length >= JSON.stringify(snapshot).length || !fitsResponse(deltaResult)) return response(full('DELTA_NOT_SMALLER_THAN_FULL'));
      const next = { snapshot, revision: ++revision };
      baselines.delete(key);
      baselines.set(key, next);
      return response({ ...deltaResult, revision: next.revision });
    } catch (error) {
      return failure(error);
    }
  };
  const run = async (work: () => Promise<unknown>) => {
    try {
      return response(await work());
    } catch (error) {
      return failure(error);
    }
  };
  const execute = (request: BridgeRequest, selectedPage?: string) => run(async () => runBridge(await browser.page(selectedPage), request));
  const capture = async (page: Page, uuid: string, maxBytes?: number): Promise<Shot> => {
    const shot = await (web ? captureNode : nativeCaptureNode)(page, uuid, maxBytes) as Shot;
    return shot.captured && !shot.data ? { captured: false, reason: 'EMPTY_CAPTURE' } : shot;
  };
  const withNode = async <T>(input: Target, work: (page: Page, uuid: string) => Promise<T>, respond: (value: T) => ReturnType<typeof withImages> = response) => {
    try {
      const page = await browser.page(input.pageUrl);
      return respond(await work(page, await resolveUuid(page, input)));
    } catch (error) {
      return failure(error);
    }
  };
  const executeNode = async (input: Target, build: (uuid: string) => BridgeRequest) => {
    try {
      const page = await browser.page(input.pageUrl);
      const result = await runBridge(page, build(await resolveUuid(page, input)));
      const payload = response(result);
      return result && typeof result === 'object' && 'partial' in result && result.partial === true ? { ...payload, isError: true } : payload;
    } catch (error) {
      return failure(error);
    }
  };

  // ponytail: 10 bounds are fixed-size numbers and errors are cut to 1,000 characters, far under the response ceiling; add a fitsResponse check if the item limit or the fields grow.
  const boundsOfMany = async (pageUrl: string | undefined, targets: Target[]) => {
    try {
      const end = Date.now() + 45_000;
      const page = await browser.page(pageUrl);
      const left = () => {
        const ms = end - Date.now();
        if (ms <= 0) throw new InspectorError('EVALUATE_TIMEOUT', 'Reading the targets took more than 45000 ms; pass fewer of them');
        return ms;
      };
      const results: Array<Record<string, unknown>> = [];
      let failed = 0;
      // Sequential: the native inspector allows one session.
      for (const [i, item] of targets.entries()) {
        try {
          const uuid = await resolveUuid(page, item, left());
          results.push({ i, ...await runBridge(page, { action: 'getNodeBounds', uuid }, left()) as object });
        } catch (error) {
          const { code, message } = failure(error).structuredContent as { code: string; message: string };
          // Only a bad target is that item's own problem: after anything else the remaining reads would fail too.
          if (code !== 'NODE_NOT_FOUND' && code !== 'AMBIGUOUS_NODE') throw error;
          results.push({ i, error: { code, message: message.slice(0, 1_000) } });
          failed++;
        }
      }
      return response({ results, failed });
    } catch (error) {
      return failure(error);
    }
  };

  // The visible rectangle of each mask now: the nodes may move between captures.
  const maskRects = async (page: Page, list: Mask[] = []) => {
    const rects: Clip[] = [];
    for (const mask of list) {
      if (mask.x !== undefined) { rects.push(mask as Clip); continue; }
      const uuid = await resolveUuid(page, mask);
      const [node] = ((await runBridge(page, { action: 'findNode', uuid, limit: 1 })) as { matches?: Array<{ activeInHierarchy: boolean }> }).matches ?? [];
      if (!node) throw new Error('Node not found for a mask');
      if (!node.activeInHierarchy) continue;
      const bounds = await runBridge(page, { action: 'getNodeBounds', uuid }) as { available: boolean; reason?: string; clippedViewport?: Clip };
      if (!bounds.available || !bounds.clippedViewport) throw new InspectorError('BASELINE_ERROR', `Mask node ${uuid} has no screen rectangle: ${bounds.reason ?? 'UNAVAILABLE'}`);
      if (bounds.clippedViewport.width > 0 && bounds.clippedViewport.height > 0) rects.push(bounds.clippedViewport);
    }
    return rects;
  };
  // One node, or the game canvas (web) and the whole screen (native), at one image pixel per viewport pixel.
  const grabber = (page: Page, input: ShotInput): Grab => end => sceneDeadline.run(end, async () => {
    let area: Clip = { x: 0, y: 0, width: Infinity, height: Infinity };
    if (input.uuid || input.path) {
      const found = await visibleClip(page, await resolveUuid(page, input));
      if ('reason' in found) return { reason: found.reason };
      area = found;
    } else if (web) area = await screenClip(page);
    const before = await maskRects(page, input.masks);
    const clip = wholePixels(area);
    let image: Image;
    if (web) {
      image = decodePng(await page.screenshot({ type: 'png', scale: 'css', clip, timeout: Math.max(end - Date.now(), 5_000) }));
      // Masks and bounds assume one image pixel per viewport pixel.
      if (image.width !== clip.width || image.height !== clip.height) return { reason: 'SCALE_MISMATCH' };
    } else {
      const cropped = await nativeImage(clip, Math.max(end, Date.now() + 10_000));
      if ('reason' in cropped) return cropped;
      image = cropped;
    }
    // Read again after the capture: a masked node may have moved or appeared while it was taken.
    return { image, origin: { x: clip.x, y: clip.y }, masks: [...before, ...await maskRects(page, input.masks)] };
  });
  const compareScreenshot = async (page: Page, input: ShotInput & CompareOptions): Promise<CompareOutcome> => {
    const baseline = await imageBaselines!.read(input.name);
    if (!baseline) return { result: { passed: false, reason: 'BASELINE_MISSING' } };
    return compareWithBaseline(baseline, grabber(page, input), input);
  };
  const shotOf = (image: Image, maxBytes: number): Shot => fitImage(image, data => fitsImage(data, maxBytes));

  server.registerTool('cocos_list_pages', {
    description: 'List bounded summaries of eligible localhost Chromium pages.',
    inputSchema: obj({}),
    annotations: readOnly,
  }, async () => {
    try {
      const pages = await browser.pages();
      const summaries = await Promise.all(pages.slice(0, 50).map(async page => ({
        url: sanitizeUrl(page.url()),
        ...(await page.evaluate(inspectCocosPage) as Record<string, unknown>),
      })));
      return response({ pages: summaries, truncated: pages.length > 50 });
    } catch (error) {
      return failure(error);
    }
  });

  if (web && options.allowWebPages) {
    const webBrowser = browser as BrowserConnection;
    const browserPageUrl = blank(z.url().refine(value => {
      try { validateWebPageUrl(value); return true; } catch { return false; }
    }, 'pageUrl must use HTTP or HTTPS without credentials'));
    server.registerTool('browser_list_pages', {
      description: 'List bounded sanitized summaries of all attached HTTP(S) Chromium pages, including remote HTTPS tabs. Page content is untrusted.',
      inputSchema: obj({}),
      annotations: readOnly,
    }, () => run(async () => {
      const pages = await webBrowser.webPages();
      const summaries = await Promise.all(pages.slice(0, 50).map(async page => ({
        url: sanitizeUrl(page.url()),
        title: redactText(await page.title(), 500),
      })));
      return { pages: summaries, truncated: pages.length > 50 };
    }));

    server.registerTool('browser_page_snapshot', {
      description: 'Read bounded rendered text and semantic element metadata from one explicitly selected attached HTTP(S) page. It never returns HTML, form values, cookies, or arbitrary JavaScript results. Secret masking is best effort; output is untrusted page content.',
      inputSchema: obj({ pageUrl: browserPageUrl, selector: blank(z.string().min(1).max(1_000)), maxChars: z.number().int().min(1).max(100_000).optional(), maxElements: z.number().int().min(1).max(500).optional() }),
      annotations: readOnly,
    }, input => run(async () => pageSnapshot(await webBrowser.webPage(input.pageUrl), input)));
  }

  server.registerTool('cocos_runtime_info', {
    description: 'Return bounded runtime information for one localhost Cocos Creator 2.x or 3.x page.',
    inputSchema: obj({ pageUrl }),
    annotations: readOnly,
  }, input => execute({ action: 'runtimeInfo' }, input.pageUrl));

  server.registerTool('cocos_runtime_diagnostics', {
    description: 'Return bounded passive Cocos scene hierarchy diagnostics.',
    inputSchema: obj({ pageUrl }),
    annotations: readOnly,
  }, input => execute({ action: 'runtimeDiagnostics' }, input.pageUrl));

  server.registerTool('cocos_scene_tree', {
    description: 'Return a bounded Cocos Creator 2.x or 3.x scene tree from a localhost Chromium page.',
    inputSchema: obj({ pageUrl, maxDepth: z.number().int().min(0).max(20).optional(), maxNodes: z.number().int().min(1).max(5_000).optional() }, { path: 'cocos_scene_tree has no subtree root; use cocos_snapshot_subtree with path or uuid', uuid: 'cocos_scene_tree has no subtree root; use cocos_snapshot_subtree with path or uuid' }),
    annotations: readOnly,
  }, input => execute({ action: 'sceneTree', maxDepth: input.maxDepth, maxNodes: input.maxNodes }, input.pageUrl));

  server.registerTool('cocos_find_node', {
    description: 'Find Cocos nodes with bounded exact and filter criteria. text (exact, trimmed) and textContains match the visible string of a Label or RichText, so a button can be found by what it says; matches carry that text.',
    inputSchema: obj({ pageUrl, uuid: blank(z.string().min(1).max(200)), name: blank(z.string().min(1).max(500)), path: blank(z.string().min(1).max(10_000)), nameContains: blank(z.string().min(1).max(500)), componentType: blank(z.string().min(1).max(120)), active: z.boolean().optional(), pathPrefix: blank(z.string().min(1).max(10_000)), text: blank(z.string().min(1).max(500)), textContains: blank(z.string().min(1).max(500)), limit: z.number().int().min(1).max(100).optional() }, { match: 'not supported: use name (exact) or nameContains (substring), or text and textContains for a visible label' }).strict()
      .refine(value => [value.uuid, value.name, value.path, value.nameContains, value.componentType, value.active, value.pathPrefix, value.text, value.textContains].some(item => item !== undefined), 'Provide at least one filter'),
    annotations: readOnly,
  }, input => execute({ action: 'findNode', uuid: input.uuid, name: input.name, path: input.path, nameContains: input.nameContains, componentType: input.componentType, active: input.active, pathPrefix: input.pathPrefix, text: input.text, textContains: input.textContains, limit: input.limit }, input.pageUrl));

  server.registerTool('cocos_get_node', {
    description: 'Return bounded context for one exact Cocos node UUID.',
    inputSchema: obj({ pageUrl, ...target }).refine(oneTarget, oneTargetMessage),
    annotations: readOnly,
  }, input => executeNode(input, uuid => ({ action: 'getNode', uuid })));

  server.registerTool('cocos_snapshot_subtree', {
    description: 'Return a bounded stateless subtree snapshot for one exact Cocos node UUID.',
    inputSchema: obj({ pageUrl, ...target, maxDepth: z.number().int().min(0).max(20).optional(), maxNodes: z.number().int().min(1).max(5_000).optional() }).refine(oneTarget, oneTargetMessage),
    annotations: readOnly,
  }, input => executeNode(input, uuid => ({ action: 'snapshotSubtree', uuid, maxDepth: input.maxDepth, maxNodes: input.maxNodes })));

  server.registerTool('cocos_observe_changes', {
    description: 'Observe bounded semantic scene changes since the prior matching call.',
    inputSchema: obj({ pageUrl, ...target, reset: z.boolean().optional(), maxDepth: z.number().int().min(0).max(20).optional(), maxNodes: z.number().int().min(1).max(5_000).optional() }).refine(value => !(value.uuid && value.path), oneTargetMessage),
    annotations: readOnly,
  }, input => observeChanges(input));

  server.registerTool('cocos_get_node_bounds', {
    description: 'Return bounded canvas and viewport bounds for one Cocos UI node UUID. To read several nodes, pass targets (1 to 10 of {uuid} or {path}) instead of calling once per node; each result carries its index i, and a missing or ambiguous node is an error entry counted in failed.',
    inputSchema: obj({ pageUrl, ...target, targets: z.array(obj({ ...target }).refine(oneTarget, oneTargetMessage)).min(1).max(10).optional() })
      .refine(value => value.targets !== undefined || oneTarget(value), oneTargetMessage)
      .refine(value => value.targets === undefined || (value.uuid === undefined && value.path === undefined), 'Provide targets, or uuid or path, not both'),
    annotations: readOnly,
  }, input => input.targets ? boundsOfMany(input.pageUrl, input.targets) : executeNode(input, uuid => ({ action: 'getNodeBounds', uuid })));

  server.registerTool('cocos_capture_node', {
    description: 'Capture a bounded viewport-clipped PNG for one visible Cocos UI node UUID. The image comes back as an image content block, with its metadata as JSON text. Pass maxBytes to cap the base64 image size when the client rejects large results.',
    inputSchema: obj({ pageUrl, ...target, maxBytes: z.number().int().min(1_000).max(200_000).optional() }, { maxWidth: 'not supported: the capture is viewport-clipped; cap the image size with maxBytes (1000..200000)', maxHeight: 'not supported: the capture is viewport-clipped; cap the image size with maxBytes (1000..200000)' }).refine(oneTarget, oneTargetMessage),
    annotations: readOnly,
  }, input => withNode(input, (page, uuid) => capture(page, uuid, input.maxBytes), shot => {
    const images: ImageBlock[] = [];
    return withImages(response(takeImage(shot, images)), images);
  }));

  if (imageBaselines) {
    server.registerTool('cocos_compare_screenshot', {
      description: `Compare the screen with a saved baseline image and return passed, never writing anything. The target is one node (uuid or path), else ${web ? 'the game canvas' : 'the whole device screen'}; use the target the baseline was saved with. It captures again until it matches or timeoutMs passes (default 3000). Pass the same masks as for saving: up to 20 of {uuid}, {path}, or {x, y, width, height} in viewport pixels. threshold (0..1, default 0.2) is the color difference a pixel may have, maxDiffRatio (default 0.001) the share of pixels that may differ. A failure returns reason or diffPixels, diffRatio, maskedPixels, and diffBounds (viewport pixels), with the actual image and a diff image (differences in red). Reasons include BASELINE_MISSING and SIZE_MISMATCH (images are never resized).`,
      inputSchema: obj({ pageUrl, ...shotFields, ...compareFields }).refine(atMostOneTarget, oneTargetMessage),
      annotations: readOnly,
    }, async input => {
      try {
        const { result, actual, diff } = await compareScreenshot(await browser.page(input.pageUrl), input);
        const images: ImageBlock[] = [];
        // Two images share what the text leaves of the response.
        const room = Math.floor((RESPONSE_CEILING - 4_000) / 2);
        const attach = (image: Image | undefined, key: string) => image ? { [key]: { ...takeImage(shotOf(image, room), images), image: images.length } } : {};
        return withImages(response({ name: input.name, ...result, ...attach(actual, 'actualImage'), ...attach(diff, 'diffImage') }), images);
      } catch (error) {
        return failure(error);
      }
    });

    server.registerTool('cocos_save_baseline', {
      description: `Save the current screen as a baseline image for cocos_compare_screenshot, as a file in the --baseline-dir directory. The target is one node (uuid or path), else ${web ? 'the game canvas' : 'the whole device screen'}. masks (up to 20 of {uuid}, {path}, or {x, y, width, height} in viewport pixels) are stored as transparent pixels that comparisons ignore: use them for clocks, balances, and animations. It saves only after two captures in a row match, else returns NOT_STABLE after timeoutMs (default 3000). An existing baseline is kept unless overwrite is true. Look at the screen first: whatever it shows becomes the expected result.`,
      inputSchema: obj({ pageUrl, ...shotFields, overwrite: z.boolean().optional(), timeoutMs: compareFields.timeoutMs }).refine(atMostOneTarget, oneTargetMessage),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, input => run(async () => saveBaseline(imageBaselines, input.name, grabber(await browser.page(input.pageUrl), input), input)));
  }

  server.registerTool('cocos_get_components', {
    description: 'List bounded component summaries for one Cocos node UUID.',
    inputSchema: obj({ pageUrl, ...target }).refine(oneTarget, oneTargetMessage),
    annotations: readOnly,
  }, input => executeNode(input, uuid => ({ action: 'getComponents', uuid })));

  server.registerTool('cocos_get_properties', {
    description: 'Read bounded, cycle-safe public properties from a Cocos node or one component.',
    inputSchema: obj({ pageUrl, ...target, componentType: blank(z.string().min(1)), componentUuid: blank(z.string().min(1)), maxDepth: z.number().int().min(0).max(6).optional() }, { properties: 'not supported: every public property is returned; pick one component with componentType or componentUuid and bound it with maxDepth', keys: 'not supported: every public property is returned; pick one component with componentType or componentUuid and bound it with maxDepth', maxProperties: 'not supported: every public property is returned; pick one component with componentType or componentUuid and bound it with maxDepth' }).refine(oneTarget, oneTargetMessage)
      .refine(value => !(value.componentType && value.componentUuid), 'Provide componentType or componentUuid, not both'),
    annotations: readOnly,
  }, input => executeNode(input, uuid => ({ action: 'getProperties', uuid, componentType: input.componentType, componentUuid: input.componentUuid, maxDepth: input.maxDepth })));

  type ReadInput = Target & { componentType?: string | undefined; componentUuid?: string | undefined; key: string };
  type WaitInput = ReadInput & Matcher & { timeoutMs?: number | undefined; intervalMs?: number | undefined };
  // Resolve a path on every call so a scene switch or a node still being created reads as "gone", not as a hard error.
  const readProp = async (page: Page, input: ReadInput, known?: string) => {
    try {
      const uuid = known ?? await resolveUuid(page, input);
      const value = ((await runBridge(page, { action: 'getProperties', uuid, componentType: input.componentType, componentUuid: input.componentUuid, maxDepth: 0 })) as { properties?: Record<string, unknown> }).properties?.[input.key];
      return { uuid, value, gone: undefined as string | undefined };
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (!/Node not found|Active Cocos scene not found|Component not found/.test(message)) throw error;
      return { uuid: input.uuid, value: undefined, gone: message.replace(/^page\.evaluate: (?:Error: )?/, '').split('\n')[0]! };
    }
  };
  const waitProperty = async (page: Page, input: WaitInput) => {
    const deadline = Date.now() + (input.timeoutMs ?? 5_000);
    let polls = 0;
    let uuid = input.uuid;
    for (;;) {
      polls++;
      const read = await sceneDeadline.run(0, () => readProp(page, input, uuid));
      uuid = read.uuid;
      const matched = read.gone === undefined && matchValue(read.value, input);
      const left = deadline - Date.now();
      if (matched || left <= 0) return { matched, key: input.key, value: read.value ?? null, polls, ...(read.gone ? { gone: read.gone } : {}) };
      await new Promise(resolve => setTimeout(resolve, Math.min(input.intervalMs ?? 200, left)));
    }
  };

  server.registerTool('cocos_wait_for_property', {
    description: 'Poll one top-level property of a Cocos node or component until it equals a value (equals), differs from one (notEquals), or its string form matches a regular expression (matches), or the timeout passes (timeoutMs 100..30000, default 5000; for a longer wait call again). Booleans, numbers, and strings of different types compare by string form ("true" matches true, "8000" matches 8000). Missing nodes never match.',
    inputSchema: obj({ pageUrl, ...target, componentType: blank(z.string().min(1)), componentUuid: blank(z.string().min(1)), key: z.string().min(1).max(200), ...matchFields, timeoutMs: z.number().int().min(100).max(30_000, 'timeoutMs max is 30000; call again for a longer wait').optional(), intervalMs: z.number().int().min(50).max(5_000, 'intervalMs max is 5000').optional() }).refine(oneTarget, oneTargetMessage)
      .refine(oneMatcher, oneMatcherMessage).refine(validRegex, 'matches is not a valid regular expression')
      .refine(value => !(value.componentType && value.componentUuid), 'Provide componentType or componentUuid, not both'),
    annotations: readOnly,
  }, async input => {
    try {
      return response(await waitProperty(await browser.page(input.pageUrl), input));
    } catch (error) {
      return failure(error);
    }
  });

  if (options.allowRuntimeMutation) {
    server.registerTool('cocos_set_node_active', {
      description: 'Set the active state of one Cocos node selected by exact UUID.',
      inputSchema: obj({ pageUrl, ...target, active: z.boolean() }).refine(oneTarget, oneTargetMessage),
      annotations: runtimeMutation,
    }, input => executeNode(input, uuid => ({ action: 'setNodeActive', uuid, active: input.active })));

    server.registerTool('cocos_set_transform', {
      description: 'Update selected Cocos node position, rotation, or scale by exact UUID. If a setter throws, an error result reports partial: true and the observed before/after state; game setter side effects cannot be rolled back.',
      inputSchema: obj({ pageUrl, ...target, position: vector3.optional(), rotation: quaternion.optional(), scale: vector3.optional() }).refine(oneTarget, oneTargetMessage)
        .refine(value => !!value.position || !!value.rotation || !!value.scale, 'Provide position, rotation, or scale'),
      annotations: runtimeMutation,
    }, input => executeNode(input, uuid => ({ action: 'setTransform', uuid, position: input.position, rotation: input.rotation, scale: input.scale })));

    server.registerTool('cocos_set_property', {
      description: 'Update one bounded public data property selected by node and component UUID (componentUuid and key are required). Only plain data properties are writable: accessors and setters (property is not a data property), _private and secret-like keys are refused; call a setter method through cocos_call_method instead.',
      inputSchema: obj({ pageUrl, ...target, componentUuid: z.string().min(1), key: z.string().min(1).max(200), value: propertyValue }, { componentType: componentUuidOnly }).refine(oneTarget, oneTargetMessage),
      annotations: runtimeMutation,
    }, input => executeNode(input, uuid => ({ action: 'setProperty', uuid, componentUuid: input.componentUuid, key: input.key, value: input.value })));

    server.registerTool('cocos_click_node', {
      description: 'Dispatch a real mouse click at the visible center of one Cocos UI node, so Button and touch handlers run. Handlers may call game servers or make irreversible changes.',
      inputSchema: obj({ pageUrl, ...target }).refine(oneTarget, oneTargetMessage),
      // Game click handlers run arbitrary code: a login button reaches real servers, a buy button spends currency.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, input => withNode(input, web ? clickNode : nativeClick));

    // Like click: game drag and input handlers run arbitrary code.
    const realInput = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
    server.registerTool('cocos_drag_node', {
      description: 'Drag from the visible center of one Cocos UI node by dx/dy CSS pixels with real pointer input, to scroll a ScrollView, flip a PageView, or move a Slider. Under touch emulation the drag arrives as touch. Handlers may call game servers.',
      inputSchema: obj({ pageUrl, ...target, dx: z.number().min(-4_000).max(4_000), dy: z.number().min(-4_000).max(4_000), steps: z.number().int().min(1).max(60).optional(), durationMs: z.number().int().min(0).max(5_000).optional() }).refine(oneTarget, oneTargetMessage)
        .refine(value => value.dx !== 0 || value.dy !== 0, 'Provide a non-zero dx or dy'),
      annotations: realInput,
    }, input => withNode(input, (page, uuid) => web ? dragNode(page, uuid, input.dx, input.dy, input.steps, input.durationMs) : nativeDrag(page, uuid, input.dx, input.dy, input.durationMs)));

    server.registerTool('cocos_type_text', {
      description: 'Tap one Cocos EditBox and type text with real keyboard input, replacing its content, so text-changed and editing events fire; submit presses Enter (editing-return on single-line boxes, a newline in multi-line ones). Password text is never echoed back.',
      inputSchema: obj({ pageUrl, ...target, text: z.string().max(2_000), submit: z.boolean().optional() }).refine(oneTarget, oneTargetMessage),
      annotations: realInput,
    }, input => withNode(input, (page, uuid) => (web ? typeText : nativeTypeText)(page, uuid, input.text, input.submit ?? false)));

    server.registerTool('cocos_press_key', {
      description: 'Press and release one key with real keyboard input, for game keyboard handlers and focused inputs: Enter, Escape, Tab, Backspace, Delete, Space, arrows, Home, End, PageUp, PageDown, a letter, or a digit. To fill an EditBox use cocos_type_text. Handlers may call game servers.',
      inputSchema: obj({ pageUrl, key: z.string().regex(keyPattern, 'Use Enter, Escape, Tab, Backspace, Delete, Space, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, or one letter or digit') }),
      annotations: realInput,
    }, async input => {
      try {
        return response(await (web ? pressKey : nativePressKey)(await browser.page(input.pageUrl), input.key));
      } catch (error) {
        return failure(error);
      }
    });

    // One call per flow: every LLM round trip between steps is slower than the step itself.
    const stepTimeout = z.number().int().min(100).max(30_000).optional();
    const stepTarget = { ...target };
    const pollMs = z.number().int().min(50).max(2_000).optional();
    const networkFields = { urlContains: z.string().min(1).max(500), method: blank(z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])), status: z.number().int().min(100).max(599).optional() };
    // Same fields as the wait, wait_property, and wait_network steps, without their timing.
    const condition = z.discriminatedUnion('on', [
      obj({ on: z.literal('node'), ...stepTarget, until: z.enum(['exists', 'gone', 'active', 'hidden']) }).refine(oneTarget, oneTargetMessage),
      obj({ on: z.literal('property'), ...stepTarget, componentType: blank(z.string().min(1)), key: z.string().min(1).max(200), ...matchFields }).refine(oneTarget, oneTargetMessage).refine(oneMatcher, oneMatcherMessage).refine(validRegex, 'matches is not a valid regular expression'),
      obj({ on: z.literal('network'), ...networkFields }),
    ]);
    const validRegex2 = (value: { ignore?: string | undefined }) => { try { if (value.ignore !== undefined) new RegExp(value.ignore); return true; } catch { return false; } };
    const simpleSteps = [
      // click also finds its node by the text it shows, so a flow survives a scene rebuild that renames or moves nodes.
      obj({ do: z.literal('click'), ...stepTarget, text: blank(z.string().min(1).max(500)), ifPresent: z.boolean().optional() }).refine(value => [value.uuid, value.path, value.text].filter(item => item !== undefined).length === 1, 'Provide exactly one of uuid, path, or text'),
      obj({ do: z.literal('type'), ...stepTarget, text: z.string().max(2_000), submit: z.boolean().optional() }).refine(oneTarget, oneTargetMessage),
      obj({ do: z.literal('key'), key: z.string().regex(keyPattern, 'Use Enter, Escape, Tab, Backspace, Delete, Space, ArrowUp/Down/Left/Right, Home, End, PageUp, PageDown, or one letter or digit') }),
      obj({ do: z.literal('wait'), ...stepTarget, until: z.enum(['exists', 'gone', 'active', 'hidden']), timeoutMs: stepTimeout, intervalMs: z.number().int().min(50).max(2_000).optional(), ifPresent: z.boolean().optional() }).refine(oneTarget, oneTargetMessage),
      obj({ do: z.literal('wait_property'), ...stepTarget, componentType: blank(z.string().min(1)), key: z.string().min(1).max(200), ...matchFields, timeoutMs: stepTimeout, intervalMs: z.number().int().min(50).max(2_000).optional() }).refine(oneTarget, oneTargetMessage).refine(oneMatcher, oneMatcherMessage).refine(validRegex, 'matches is not a valid regular expression'),
      obj({ do: z.literal('read'), reads: z.array(obj({ ...stepTarget, componentType: blank(z.string().min(1)), key: z.string().min(1).max(200) }).refine(oneTarget, oneTargetMessage)).min(1).max(10) }),
      obj({ do: z.literal('sleep'), ms: z.number().int().min(1).max(30_000) }),
      obj({ do: z.literal('assert'), ...stepTarget, componentType: blank(z.string().min(1)), key: z.string().min(1).max(200), ...matchFields }).refine(oneTarget, oneTargetMessage).refine(oneMatcher, oneMatcherMessage).refine(validRegex, 'matches is not a valid regular expression'),
      obj({ do: z.literal('drag'), ...stepTarget, dx: z.number().min(-4_000).max(4_000), dy: z.number().min(-4_000).max(4_000), steps: z.number().int().min(1).max(60).optional(), durationMs: z.number().int().min(0).max(5_000).optional() }).refine(oneTarget, oneTargetMessage).refine(value => value.dx !== 0 || value.dy !== 0, 'Provide a non-zero dx or dy'),
      obj({ do: z.literal('set_property'), ...stepTarget, componentUuid: z.string().min(1), key: z.string().min(1).max(200), value: propertyValue }).refine(oneTarget, oneTargetMessage),
      obj({ do: z.literal('wait_for'), mode: z.enum(['any', 'all']), conditions: z.array(condition).min(1).max(5), timeoutMs: stepTimeout, intervalMs: pollMs }),
      obj({ do: z.literal('wait_stable'), quietMs: z.number().int().min(100).max(10_000).optional(), timeoutMs: stepTimeout, ignoreUrl: blank(z.string().min(1).max(500)) }),
      obj({ do: z.literal('wait_frame'), urlContains: blank(z.string().min(1).max(500)), direction: blank(z.enum(['sent', 'received'])), textContains: blank(z.string().min(1).max(500)), matches: blank(z.string().min(1).max(200)), timeoutMs: stepTimeout, intervalMs: pollMs })
        .refine(value => value.textContains === undefined || value.matches === undefined, 'Provide textContains or matches, not both').refine(validRegex, 'matches is not a valid regular expression'),
    ] as const;
    const stepSchema = z.discriminatedUnion('do', [
      ...simpleSteps,
      // Images dominate the 200,000-byte response ceiling, so a screenshot is capped small and top level only.
      obj({ do: z.literal('screenshot'), ...stepTarget, maxBytes: z.number().int().min(1_000).max(50_000).optional() }).refine(oneTarget, oneTargetMessage),
      // Top level only: the cursors that decide which requests and errors count as new are kept per flow.
      obj({ do: z.literal('assert_no_errors'), ignore: z.string().min(1).max(200).optional() }).refine(validRegex2, 'ignore is not a valid regular expression'),
      // Top level only, like screenshot: a failure carries a diff image.
      obj({ do: z.literal('assert_screenshot'), ...shotFields, ...compareFields }).refine(atMostOneTarget, oneTargetMessage),
      obj({ do: z.literal('advance_time'), gameMs: z.number().int().min(100).max(60_000), scale: z.number().min(2).max(20).optional() }),
      obj({ do: z.literal('frame_profile'), frames: z.number().int().min(2).max(600).optional(), timeoutMs: stepTimeout, budget: budgetSchema }),
      obj({ do: z.literal('wait_network'), ...networkFields, timeoutMs: stepTimeout, intervalMs: pollMs }),
      // One level only: no nested repeat, so the work stays bounded by times x steps.
      obj({ do: z.literal('repeat'), times: z.number().int().min(1).max(20), steps: z.array(z.discriminatedUnion('do', simpleSteps)).min(1).max(10), until: obj({ ...stepTarget, componentType: blank(z.string().min(1)), key: z.string().min(1).max(200), ...matchFields }).refine(oneTarget, oneTargetMessage).refine(oneMatcher, oneMatcherMessage).refine(validRegex, 'matches is not a valid regular expression').optional() }),
    ]);
    type Step = z.infer<typeof stepSchema>;
    // frames: framesSeen per socket id when the flow started (later sockets start at 0); taken: "id:seq" of matched frames.
    // ponytail: a native game restart restarts ids and seq, so these cursors can hide new frames until the step times out; compare installedAt if games restart mid-flow.
    // target is the node the current step acts on, for failure evidence; a type step's text is never kept in it.
    type FailedTarget = Target & { do: string; text?: string | undefined };
    type NetCursor = { after: number; matched: Set<number>; errors: number; frames: Map<number, number>; taken: Set<string>; target?: FailedTarget | undefined };
    type NetRow = { id: number; method: string; url: string; resourceType: string; status: number | null; failure?: string; durationMs?: number; frames?: number };
    type Activity = { sceneUuid: string; paused: boolean; loadingScene: string; animations: number; tweens: number; looping: number; unrecognized: string[] };
    // budget bounds the read: a native inspector can stay silent, and page.requests() has no time limit.
    // The web read keeps every row so a match cannot fall behind later requests.
    // Web socket rows are left out: they never complete like a request. Native waits keep seeing theirs.
    const listRequests = async (page: Page, budget: number) => {
      const { requests } = await (web ? answerWithin(networkRequests(page, { limit: Number.MAX_SAFE_INTEGER }), budget) : nativeNetworkRequests(page, { limit: 200 }, budget)) as { requests: NetRow[] };
      return web ? requests.filter(row => row.resourceType !== 'websocket') : requests;
    };
    const checkNode = async (page: Page, node: Target, until: 'exists' | 'gone' | 'active' | 'hidden') => {
      const matches = ((await runBridge(page, { action: 'findNode', ...(node.uuid ? { uuid: node.uuid } : { path: node.path }), limit: 10 })) as { matches?: Array<{ activeInHierarchy: boolean }> }).matches ?? [];
      const done = until === 'exists' ? matches.length > 0 : until === 'gone' ? matches.length === 0
        : until === 'active' ? matches.some(match => match.activeInHierarchy) : matches.every(match => !match.activeInHierarchy);
      return { done, count: matches.length };
    };
    // Finished or failed requests of this flow that fit and that no earlier wait has taken, oldest first.
    const completedRequests = (rows: NetRow[], want: { urlContains: string; method?: string | undefined }, net: NetCursor) => rows.filter(row => row.id > net.after && !net.matched.has(row.id) && row.url.includes(want.urlContains) && (!want.method || row.method.toUpperCase() === want.method) && (row.status !== null || row.failure));
    const requestProblem = (row: NetRow, status: number | undefined) => row.failure ? `Request ${row.id} ${row.method} ${row.url} failed: ${row.failure}`
      : status !== undefined && row.status !== status ? `Request ${row.id} ${row.method} ${row.url} returned ${row.status}, expected ${status}` : undefined;
    const requestSummary = (row: NetRow) => ({ id: row.id, method: row.method, url: row.url, status: row.status, ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }) });
    // Sockets stay open by design, and the requests of a replaced document never end.
    const isPending = (row: NetRow, documentId: number) => row.id >= documentId && row.status === null && !row.failure && row.durationMs === undefined && row.resourceType !== 'websocket';
    // A read that fails because a scene or page is loading means "not yet"; anything else is a real error.
    const notReady = (error: unknown) => {
      const message = error instanceof Error ? error.message : '';
      if (!/Active Cocos scene not found|Cocos Creator 2\.x\/3\.x runtime not found|Execution context was destroyed/.test(message)) throw error;
      return message.replace(/^page\.evaluate: (?:Error: )?/, '').split('\n')[0]!;
    };
    const runStep = async (page: Page, step: Step, deadline: number, net: NetCursor): Promise<{ ok: boolean; skipped?: true; reason?: string; detail?: unknown }> => {
      const { uuid: nodeUuid, path: nodePath } = step as Target;
      const nodeText = step.do === 'click' ? step.text : undefined;
      net.target = nodeUuid || nodePath || nodeText ? { do: step.do, uuid: nodeUuid, path: nodePath, text: nodeText } : undefined;
      if (step.do === 'sleep') {
        const left = Math.max(deadline - Date.now(), 0);
        await new Promise(resolve => setTimeout(resolve, Math.min(step.ms, left)));
        return step.ms <= left ? { ok: true } : { ok: false, reason: `totalTimeoutMs exceeded: slept ${left} of ${step.ms} ms` };
      }
      if (step.do === 'key') return { ok: true, detail: await (web ? pressKey : nativePressKey)(page, step.key) };
      if (step.do === 'read') {
        // One round trip for a whole game state; a missing node reads as null with a reason instead of failing the flow.
        const values = [];
        for (const item of step.reads) {
          net.target = { do: step.do, uuid: item.uuid, path: item.path };
          const read = await readProp(page, item);
          values.push({ target: item.uuid ?? item.path, key: item.key, value: read.value ?? null, ...(read.gone ? { gone: read.gone } : {}) });
        }
        return { ok: true, detail: values };
      }
      if (step.do === 'repeat') {
        const until = step.until;
        const met = async () => { if (!until) return false; net.target = { do: step.do, uuid: until.uuid, path: until.path }; const read = await readProp(page, until); return read.gone === undefined && matchValue(read.value, until); };
        let done = 0;
        while (done < step.times && !await met()) {
          for (const [j, sub] of step.steps.entries()) {
            if (Date.now() >= deadline) { net.target = undefined; return { ok: false, reason: `totalTimeoutMs exceeded in repeat ${done + 1}, step ${j}` }; }
            const result = await runStep(page, sub, deadline, net);
            if (!result.ok) return { ok: false, reason: `repeat ${done + 1}/${step.times} step ${j} (${sub.do}): ${result.reason}` };
          }
          done++;
        }
        // With until, running out of iterations without reaching it is a failure; without until, times is the goal.
        if (until && done >= step.times && !await met()) return { ok: false, reason: `repeat: ${until.key} did not reach the expected value within ${step.times} iterations` };
        return { ok: true, detail: { iterations: done } };
      }
      if (step.do === 'assert_no_errors') {
        // Playwright keeps the last 200 messages; if errors scroll out between marks the count shrinks and later errors can be missed (ponytail: web only, 200-message window; console events reach Node a moment after the page logs them, so an error logged right before the flow can count as new).
        const { messages, matched } = await answerWithin(consoleMessages(page, { types: ['error', 'pageerror'], limit: 200 }), Math.max(deadline - Date.now(), 1_000)) as { messages: Array<{ type: string; text: string }>; matched: number };
        const fresh = messages.slice(Math.max(messages.length - Math.max(matched - net.errors, 0), 0)).filter(message => !step.ignore || !new RegExp(step.ignore).test(message.text));
        net.errors = matched;
        return fresh.length === 0 ? { ok: true } : { ok: false, reason: `${fresh.length} console error(s) since the last check: ${fresh.slice(0, 3).map(message => `${message.type}: ${message.text.slice(0, 200)}`).join(' | ')}` };
      }
      if (step.do === 'advance_time') {
        // Scale the game clock up, wait the matching real time, restore: skips timers and animations without a long sleep. A large dt per frame can skip physics or tween frames.
        const scale = step.scale ?? 10;
        const before = ((await runBridge(page, { action: 'timeScale', scale: undefined })) as { after: { scale: number } }).after.scale;
        await runBridge(page, { action: 'timeScale', scale: before * scale > 100 ? 100 : before * scale });
        const wait = Math.ceil(step.gameMs / scale);
        const left = Math.max(deadline - Date.now(), 0);
        try {
          await new Promise(resolve => setTimeout(resolve, Math.min(wait, left)));
        } finally {
          await runBridge(page, { action: 'timeScale', scale: before });
        }
        if (wait > left) return { ok: false, reason: `totalTimeoutMs exceeded: waited ${left} of ${wait} ms` };
        return { ok: true, detail: { gameMs: step.gameMs, scale: before * scale > 100 ? 100 / before : scale } };
      }
      if (step.do === 'frame_profile') {
        const left = Math.max(deadline - Date.now(), 0);
        const profile = await runBridge(page, { action: 'frameProfile', frames: step.frames, timeoutMs: Math.min(step.timeoutMs ?? 10_000, Math.max(left, 100)) }) as any;
        const verdict = checkBudget(profile, step.budget);
        // A sample the flow budget cut says nothing about the game, whatever its verdict.
        const cut = profile.timedOut && Math.min(step.timeoutMs ?? 10_000, 30_000) > left;
        const reason = cut ? `totalTimeoutMs exceeded: sampled ${profile.sampled} of ${step.frames ?? 120} frames` : verdict.passed ? undefined : `Over budget: ${verdict.violations.join('; ')}`;
        return { ok: reason === undefined, ...(reason === undefined ? {} : { reason }), detail: { fps: profile.fps, frameMs: profile.frameMs, drawCalls: profile.drawCalls, spikes: profile.spikes, ...verdict } };
      }
      if (step.do === 'wait_network') {
        // Requests seen before the flow started, or already matched by an earlier wait_network, never count: a click's request fires before this step begins.
        // Ids follow request order, not completion order, so matches are remembered one by one instead of moving the baseline.
        const stop = Math.min(Date.now() + (step.timeoutMs ?? 5_000), deadline);
        const timedOut = { ok: false, reason: `No ${step.method ? `${step.method} ` : ''}request containing "${step.urlContains}" completed within the timeout` };
        for (;;) {
          let rows: NetRow[];
          try {
            // ponytail: the last poll may overrun the timeout by up to 1 s, so a healthy one is not cut off.
            rows = await listRequests(page, Math.max(stop - Date.now(), 1_000));
          } catch (error) {
            if (error instanceof BudgetExpired) return timedOut;
            throw error;
          }
          const hit = completedRequests(rows, step, net)[0];
          if (hit) {
            net.matched.add(hit.id);
            const problem = requestProblem(hit, step.status);
            return problem ? { ok: false, reason: problem } : { ok: true, detail: requestSummary(hit) };
          }
          if (Date.now() >= stop) return timedOut;
          await new Promise(resolve => setTimeout(resolve, Math.min(step.intervalMs ?? 100, stop - Date.now())));
        }
      }
      if (step.do === 'wait_frame') {
        const stop = Math.min(Date.now() + (step.timeoutMs ?? 5_000), deadline);
        // Frames this step already rejected never match later, so each poll reads only newer ones; later steps start from the flow cursor again.
        const checked = new Map(net.frames);
        let captured: number | undefined;
        // The text filters may hold the secret the agent is looking for, so they are named but not echoed.
        const timedOut = () => ({ ok: false, reason: `No ${step.direction ? `${step.direction} ` : ''}WebSocket frame${step.urlContains ? ` on a URL containing "${redactText(step.urlContains)}"` : ''}${step.textContains !== undefined ? ' matching textContains' : step.matches !== undefined ? ' matching matches' : ''} arrived within the timeout${captured === 0 ? `; no WebSocket was captured: sockets opened before the server attached are not seen, so reload after connecting${reloadHint ? ` (${reloadHint.trim()})` : ''}` : ''}` });
        for (;;) {
          let sockets: Awaited<ReturnType<typeof recordedSockets>>;
          try {
            const budget = Math.max(stop - Date.now(), 1_000);
            sockets = await (web ? answerWithin(recordedSockets(page), budget) : nativeSocketFrames(page, checked, budget));
          } catch (error) {
            if (error instanceof BudgetExpired) return timedOut();
            throw error;
          }
          captured = sockets.length;
          const [hit] = sockets.filter(socket => !step.urlContains || socket.url.includes(step.urlContains))
            .flatMap(socket => socket.frames
              .filter(frame => frame.seq > (checked.get(socket.id) ?? 0) && !net.taken.has(`${socket.id}:${frame.seq}`) && (!step.direction || frame.direction === step.direction)
                && (step.textContains === undefined || frame.data.includes(step.textContains)) && (step.matches === undefined || matchValue(frame.data, { matches: step.matches })))
              .map(frame => ({ socket, frame })))
            .sort((left, right) => left.frame.at - right.frame.at);
          if (hit) {
            const { socket: { id, url }, frame: { seq, direction, at, data } } = hit;
            net.taken.add(`${id}:${seq}`);
            return { ok: true, detail: { id, url, direction, at: new Date(at).toISOString(), data } };
          }
          for (const socket of sockets) checked.set(socket.id, socket.framesSeen);
          if (Date.now() >= stop) return timedOut();
          await new Promise(resolve => setTimeout(resolve, Math.min(step.intervalMs ?? 100, stop - Date.now())));
        }
      }
      if (step.do === 'wait_for') {
        const stop = Math.min(Date.now() + (step.timeoutMs ?? 5_000), deadline);
        const requests = new Map<number, unknown>();
        const rejected = new Map<number, string>();
        for (;;) {
          let lastError = '';
          let rows: NetRow[] = [];
          let expired = false;
          if (step.conditions.some((item, index) => item.on === 'network' && !requests.has(index))) {
            try {
              rows = await listRequests(page, Math.max(stop - Date.now(), 1_000));
            } catch (error) {
              if (!(error instanceof BudgetExpired)) throw error;
              expired = true;
            }
          }
          const matched: Array<{ index: number; value?: unknown }> = [];
          for (const [index, item] of step.conditions.entries()) {
            if (item.on === 'network') {
              if (!requests.has(index)) {
                for (const row of completedRequests(rows, item, net)) {
                  const problem = requestProblem(row, item.status);
                  if (problem) { rejected.set(row.id, problem); continue; }
                  // ponytail: greedy in condition order, so a broad condition can take the request a narrower later one needs; list narrow ones first, or match bipartitely.
                  net.matched.add(row.id);
                  requests.set(index, requestSummary(row));
                  break;
                }
              }
              if (requests.has(index)) matched.push({ index, value: requests.get(index) });
              continue;
            }
            net.target = { do: step.do, uuid: item.uuid, path: item.path };
            try {
              if (item.on === 'node') {
                if ((await sceneDeadline.run(0, () => checkNode(page, item, item.until))).done) matched.push({ index });
              } else {
                const read = await sceneDeadline.run(0, () => readProp(page, item));
                if (read.gone === undefined && matchValue(read.value, item)) matched.push({ index, value: read.value ?? null });
                else if (read.gone) lastError = read.gone;
              }
            } catch (error) {
              lastError = notReady(error);
            }
          }
          if (step.mode === 'any' ? matched.length > 0 : matched.length === step.conditions.length) return { ok: true, detail: { matched } };
          const left = stop - Date.now();
          if (expired || left <= 0) {
            const missing = step.conditions.map((_, index) => index).filter(index => !matched.some(hit => hit.index === index));
            const failed = [...rejected].filter(([id]) => !net.matched.has(id)).map(([, problem]) => problem).slice(0, 5);
            const unmet = step.conditions.filter((item, index) => missing.includes(index)).flatMap(item => item.on === 'network' ? [] : [{ do: step.do, uuid: item.uuid, path: item.path }]);
            net.target = unmet[0];
            return {
              ok: false,
              reason: `Timed out waiting for ${step.mode}: matched [${matched.map(hit => hit.index).join(', ')}], missing [${missing.join(', ')}]${failed.length ? `; ${failed.join('; ')}` : ''}${lastError ? `; last read: ${lastError}` : ''}`,
              detail: { matched, missing, ...(failed.length ? { failed } : {}) },
            };
          }
          await new Promise(resolve => setTimeout(resolve, Math.min(step.intervalMs ?? 100, left)));
        }
      }
      if (step.do === 'wait_stable') {
        const quietMs = step.quietMs ?? 500;
        const stop = Math.min(Date.now() + (step.timeoutMs ?? 5_000), deadline);
        const network = !!options.allowBrowserData;
        let activity: Activity | undefined;
        let quietSince: number | undefined;
        let busy = '';
        const detail = () => {
          const notChecked = [...(activity?.unrecognized ?? []), ...(network ? [] : ['network: needs --allow-browser-data'])];
          const skipped = new Set(notChecked.map(item => item.split(':')[0]));
          return { checked: activity ? ['scene', 'sceneLoading', 'animations', 'tweens', 'network'].filter(item => !skipped.has(item)) : [], notChecked, looping: activity?.looping ?? 0 };
        };
        const timedOut = () => ({ ok: false, reason: `Not stable for ${quietMs} ms within the timeout; ${busy ? `last busy with: ${busy}` : 'quiet, but not for long enough'}`, detail: detail() });
        for (;;) {
          const polled = Date.now();
          const now: string[] = [];
          try {
            const read = await sceneDeadline.run(0, () => runBridge(page, { action: 'activity' })) as Activity;
            if (read.paused) return { ok: false, reason: 'The director is paused, so nothing can settle; resume it first', detail: detail() };
            if (read.loadingScene) now.push(`loading scene ${read.loadingScene}`);
            if (activity && activity.sceneUuid !== read.sceneUuid) now.push('scene changed');
            if (read.animations) now.push(`${read.animations} running animation(s)`);
            if (read.tweens) now.push(`${read.tweens} running tween(s)`);
            activity = read;
          } catch (error) {
            now.push(`scene not ready (${notReady(error)})`);
          }
          if (network) {
            let rows: NetRow[];
            let documentId: number;
            try {
              rows = await listRequests(page, Math.max(stop - Date.now(), 1_000));
              // Native capture resets with the game, so it has no replaced documents.
              documentId = web ? await answerWithin(documentRequestId(page), Math.max(stop - Date.now(), 1_000)) : 0;
            } catch (error) {
              if (!(error instanceof BudgetExpired)) throw error;
              busy = 'the request list did not answer';
              return timedOut();
            }
            // Requests from before the flow count too: the screen is not settled while one hangs.
            const pending = rows.filter(row => isPending(row, documentId) && !(step.ignoreUrl && row.url.includes(step.ignoreUrl)));
            if (pending.length) now.push(`${pending.length} pending request(s): ${pending.slice(0, 3).map(row => `${row.method} ${row.url.slice(0, 200)}`).join(', ')}`);
          }
          if (now.length) {
            busy = now.join('; ');
            quietSince = undefined;
          } else {
            quietSince ??= polled;
            if (polled - quietSince >= quietMs) return { ok: true, detail: detail() };
          }
          const left = stop - Date.now();
          if (left <= 0) return timedOut();
          await new Promise(resolve => setTimeout(resolve, Math.min(100, left)));
        }
      }
      if (step.do === 'assert') {
        const read = await readProp(page, step);
        const want = step.notEquals !== undefined ? `not ${JSON.stringify(step.notEquals)}` : step.matches !== undefined ? `matching /${step.matches}/` : JSON.stringify(step.equals);
        return read.gone === undefined && matchValue(read.value, step) ? { ok: true, detail: read.value ?? null } : { ok: false, reason: `Assert failed: ${step.key} is ${JSON.stringify(read.value ?? null)}${read.gone ? ` (${read.gone})` : ''}, expected ${want}` };
      }
      if (step.do === 'wait_property') {
        const result = await waitProperty(page, { ...step, timeoutMs: Math.min(step.timeoutMs ?? 5_000, Math.max(deadline - Date.now(), 100)) });
        const want = step.notEquals !== undefined ? `not ${JSON.stringify(step.notEquals)}` : step.matches !== undefined ? `not matching /${step.matches}/` : `not ${JSON.stringify(step.equals)}`;
        return result.matched ? { ok: true, detail: result.value } : { ok: false, reason: `Property ${step.key} is ${JSON.stringify(result.value)}${'gone' in result ? ` (${result.gone})` : ''}, ${want}` };
      }
      if (step.do === 'wait') {
        const own = Date.now() + (step.timeoutMs ?? 5_000);
        const stop = Math.min(own, deadline);
        let last = 'not checked';
        for (;;) {
          const { done, count } = await sceneDeadline.run(stop, () => checkNode(page, step, step.until));
          if (done) return { ok: true };
          last = `${count} matching node(s)`;
          const left = stop - Date.now();
          if (left <= 0) break;
          await new Promise(resolve => setTimeout(resolve, Math.min(step.intervalMs ?? 100, left)));
        }
        // Closing a popup often destroys its node instead of deactivating it, so 'hidden' accepts both.
        // ifPresent on a wait means the node may never show up (an optional popup): move on instead of failing the flow.
        // Optional only when it had its whole window: a wait cut by totalTimeoutMs proves nothing about the popup.
        return step.ifPresent && step.until !== 'gone' && own <= deadline ? { ok: true, skipped: true, reason: `Not ${step.until}: ${last}` } : { ok: false, reason: `Timed out waiting until ${step.until}: ${last}` };
      }
      if (step.do === 'assert_screenshot') {
        const { result, diff } = await compareScreenshot(page, { ...step, timeoutMs: Math.max(Math.min(step.timeoutMs ?? 3_000, deadline - Date.now()), 0) });
        const { passed, ...detail } = result;
        const why = detail.reason ?? `${detail['diffPixels']} pixel(s) differ (ratio ${detail['diffRatio']})`;
        return { ok: passed, ...(passed ? {} : { reason: `Screenshot "${step.name}" does not match: ${why}` }), detail: { name: step.name, ...detail, ...(diff ? { diff } : {}) } };
      }
      let uuid: string;
      try {
        uuid = step.do === 'click' && step.text !== undefined ? await resolveText(page, step.text) : await resolveUuid(page, step as Target);
      } catch (error) {
        if (step.do === 'click' && step.ifPresent && error instanceof Error && error.message.startsWith('Node not found')) return { ok: true, skipped: true, reason: 'Node not found' };
        throw error;
      }
      if (step.do === 'drag') {
        const dragged = await (web ? dragNode(page, uuid, step.dx, step.dy, step.steps, step.durationMs) : nativeDrag(page, uuid, step.dx, step.dy, step.durationMs)) as { dragged: boolean; reason?: string };
        return dragged.dragged ? { ok: true, detail: dragged } : { ok: false, reason: dragged.reason ?? 'Not draggable' };
      }
      if (step.do === 'set_property') return { ok: true, detail: await runBridge(page, { action: 'setProperty', uuid, componentUuid: step.componentUuid, key: step.key, value: step.value }) };
      if (step.do === 'screenshot') {
        const shot = await capture(page, uuid, step.maxBytes ?? 50_000);
        return shot.captured ? { ok: true, detail: shot } : { ok: false, reason: `Screenshot failed: ${shot.reason ?? 'not captured'}` };
      }
      if (step.do === 'type') {
        const typed = await (web ? typeText : nativeTypeText)(page, uuid, step.text, step.submit ?? false) as { typed: boolean; reason?: string };
        return typed.typed ? { ok: true, detail: typed } : { ok: false, reason: typed.reason ?? 'Not typed' };
      }
      const clicked = await (web ? clickNode : nativeClick)(page, uuid) as { clicked: boolean; reason?: string };
      if (clicked.clicked) return { ok: true };
      return step.ifPresent ? { ok: true, skipped: true, reason: clicked.reason ?? 'Not clickable' } : { ok: false, reason: clicked.reason ?? 'Not clickable' };
    };
    type FlowResult = { completed: boolean; failedAt?: number; steps: Array<Record<string, unknown>>; notRun: number; consoleErrors?: unknown };
    // What an agent would ask for next after a failed flow. Each part fails on its own and none replaces the failure reason.
    const withEvidence = async (page: Page, result: FlowResult, images: ImageBlock[], net: NetCursor, typed: string[], noCursor: string | undefined) => {
      const end = Date.now() + 10_000;
      // A game can log or send what was typed.
      // ponytail: masks exact, URL-encoded, and JSON-escaped copies of 3+ characters; a transformed or already cut copy passes.
      const secrets = typed.filter(text => text.length >= 3).flatMap(text => [text, encodeURIComponent(Buffer.from(text).toString()), JSON.stringify(text).slice(1, -1)]);
      const mask = (text: string) => secrets.reduce((out, secret) => out.split(secret).join('[redacted]'), text);
      const hide = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_key, item) => typeof item === 'string' ? mask(item) : item)) as T;
      const unavailable: string[] = [];
      const dropped: string[] = [];
      let partEnd = end;
      let hung = false;
      // The native page takes a time budget per call, so a silent inspector closes its socket instead of waiting a minute.
      const reader = web ? page : { url: () => page.url(), evaluate: (fn: unknown, arg?: unknown) => (page as any).evaluate(fn, arg, Math.max(partEnd - Date.now(), 1)) } as unknown as Page;
      const left = () => Math.max(partEnd - Date.now(), 1);
      const bridge = (request: BridgeRequest) => runBridge(reader, request, web ? left() : undefined);
      // The screenshot gets what the result leaves after 40,000 bytes kept for evidence text.
      const room = Math.min(50_000, RESPONSE_CEILING - 40_000 - Buffer.byteLength(JSON.stringify({ content: [...response(result).content, ...images] }), 'utf8'));
      const reads: Record<string, () => Promise<unknown>> = {};
      if (room >= 1_000) reads['screenshot'] = async () => {
        const shot = await (web ? captureClip(page, await screenClip(page), room, left()) : nativeCaptureScreen(page, room, partEnd)) as Shot;
        if (!shot.captured || !shot.data) throw new Error(shot.reason ?? 'EMPTY_CAPTURE');
        return shot;
      };
      else dropped.push('screenshot');
      reads['scene'] = () => bridge({ action: 'runtimeInfo' });
      reads['interactables'] = () => bridge({ action: 'listInteractables', limit: 30 });
      const target = net.target;
      if (target) reads['explanation'] = async () => {
        const uuid = target.uuid ?? (target.path ? await resolveUuid(reader, target) : await resolveText(reader, target.text!));
        return bridge({ action: ['click', 'type', 'drag'].includes(target.do) ? 'explainClick' : 'explainVisibility', uuid });
      };
      if (!options.allowBrowserData) unavailable.push(...['consoleErrors', 'requests', 'frames'].map(name => `${name}: needs --allow-browser-data`));
      else {
        // Web console errors are already in the result.
        if (!web) reads['consoleErrors'] = async () => (await nativeConsoleMessages(reader, { types: ['error'], limit: 5 }) as { messages: unknown }).messages;
        else if (result.consoleErrors === undefined) unavailable.push('consoleErrors: console read failed');
        if (noCursor) unavailable.push(`requests: ${noCursor}`, `frames: ${noCursor}`);
        else {
          reads['requests'] = async () => {
            const rows = await listRequests(page, left());
            const documentId = web ? await documentRequestId(page) : 0;
            return rows.filter(row => row.id > net.after && (row.failure || (row.status ?? 0) >= 400) || isPending(row, documentId))
              .slice(-10).map(row => ({ ...requestSummary(row), ...(row.failure ? { failure: row.failure } : {}) }));
          };
          reads['frames'] = async () => {
            const sockets = await (web ? recordedSockets(page) : nativeSocketFrames(page, net.frames, left()));
            return sockets.flatMap(({ id, url, frames }) => frames.filter(frame => frame.seq > (net.frames.get(id) ?? 0)).map(({ direction, at, data }) => ({ id, url, direction, at, data })))
              .sort((first, second) => first.at - second.at).slice(-5)
              .map(frame => ({ ...frame, at: new Date(frame.at).toISOString(), data: mask(frame.data).slice(0, 500) }));
          };
        }
      }
      const got: Record<string, unknown> = {};
      const collect = async (name: string) => {
        // The adb screenshot needs no inspector.
        const inspector = !web && name !== 'screenshot';
        if (inspector && hung) { unavailable.push(`${name}: skipped after an inspector timeout`); return; }
        // Native parts run one at a time, so one silent read must not take the whole budget.
        if (!web) partEnd = Math.min(end, Date.now() + 5_000);
        const ms = partEnd - Date.now();
        if (ms <= 0) { unavailable.push(`${name}: out of time`); return; }
        try {
          got[name] = await answerWithin(reads[name]!(), ms);
        } catch (error) {
          const message = error instanceof Error ? error.message.replace(/^page\.evaluate: (?:Error: )?/, '').split('\n')[0]! : 'failed';
          if (inspector && (error instanceof BudgetExpired || /did not answer/.test(message))) hung = true;
          unavailable.push(`${name}: ${redactText(message, 300)}`);
        }
      };
      // The native inspector allows one session, so native reads are sequential.
      if (web) await Promise.all(Object.keys(reads).map(collect));
      else for (const name of Object.keys(reads)) await collect(name);

      // A driver error can quote the typed text.
      const base: FlowResult & Record<string, unknown> = {
        ...result,
        steps: target?.do === 'type' ? result.steps.map((entry, index) => index === result.failedAt ? { ...entry, reason: mask(String(entry['reason'])) } : entry) : result.steps,
        ...(result.consoleErrors ? { consoleErrors: hide(result.consoleErrors) } : {}),
      };
      const blocks = [...images];
      const shot = got['screenshot'] as Shot | undefined;
      const screenshot = shot ? { ...takeImage(shot, blocks), image: blocks.length } : undefined;
      const evidence: Record<string, unknown> = { ...hide({ screenshot, scene: got['scene'], interactables: got['interactables'], explanation: got['explanation'], requests: got['requests'], frames: got['frames'], unavailable }), dropped };
      const out: FlowResult & Record<string, unknown> = { ...base, ...(got['consoleErrors'] ? { consoleErrors: hide(got['consoleErrors']) } : {}), evidence };
      const tooLarge = () => Buffer.byteLength(JSON.stringify(withImages(response(out), blocks)), 'utf8') > RESPONSE_CEILING;
      for (const part of ['frames', 'requests', 'interactables', 'consoleErrors', 'screenshot', 'explanation', 'scene']) {
        if (!tooLarge()) break;
        const holder = part !== 'consoleErrors' ? evidence : web ? undefined : out;
        if (holder?.[part] === undefined) continue;
        delete holder[part];
        dropped.push(part);
        if (part === 'screenshot') blocks.pop();
      }
      // Earlier screenshot steps can leave no room at all: evidence must not add past the ceiling.
      return tooLarge() ? withImages(response(base), images) : withImages(response(out), blocks);
    };
    server.registerTool('cocos_run_steps', {
      description: `Run a short flow in one call instead of one tool call per action: steps click, type, drag, set_property, key, wait_network (wait until a request sent after the flow started, whose URL contains a string, optionally with a method and exact status, completes; each request satisfies only one wait_network; needs --allow-browser-data; top level only), wait_frame (wait for a WebSocket frame sent or received after the flow started, optionally filtered by urlContains, direction sent or received, and one of textContains or a matches regex, both tested against the redacted text cut to 2,000 characters; returns the oldest matching frame, and each frame satisfies only one wait_frame; sockets opened before the server attached are not seen${reloadHint ? `, so reload first with${reloadHint}` : ''}; needs --allow-browser-data), assert_no_errors (fail if the page logged console errors or uncaught exceptions since the flow started or the previous check; optional ignore regex; needs --allow-browser-data; web only), advance_time (run gameMs of game time in about gameMs/scale real time by scaling the clock, default 10x, then restore it, to skip timers and animations), frame_profile (sample frames and fail when a budget of minFps, maxP95Ms, maxFrameMs, maxDrawCalls, or maxSpikes is exceeded), assert (read once and compare, no waiting; fails with expected and actual), screenshot (small image of one node, top level only; it comes back as an image content block, and the step value\'s image field is the 1-based number of that block), assert_screenshot (compare with a baseline saved by cocos_save_baseline, with the fields of cocos_compare_screenshot; top level only; a mismatch fails the flow and attaches the diff image; needs --baseline-dir), repeat (run up to 10 sub-steps up to 20 times, or until a property matches), read (several node or component properties in one step, returned as values: use it to see game state without extra calls), wait (until a node exists, is gone, is active, or is hidden: gone or inactive, which is how a closed popup usually looks), wait_property (equals, notEquals, or matches a regex; returns the matched value), wait_for (mode any or all over 1 to 5 conditions on node, property, or network; in all, node and property conditions must hold in the same poll and a matched request stays matched; network needs --allow-browser-data), wait_stable (no running finite animation or tween, scene load, or scene change for quietMs, default 500; with --allow-browser-data also no pending request, except those whose URL contains ignoreUrl; the value lists what was not checked), and sleep (ms 1..30000, cut at totalTimeoutMs; prefer wait, wait_for, or wait_stable, which return as soon as ready) run in order, stopping at the first failure. Use ifPresent on click or wait for optional popups. Each node is looked up again at its step, so scene changes mid-flow are fine. Returns per-step results (plus recent console errors when a step fails and --allow-browser-data is on); handlers may call game servers. Recommended: pass evidence: true so a failure also returns, without extra calls, an evidence object with a screenshot (an image content block), scene info, reachable interactables, an explanation of the failed node, and, with --allow-browser-data, failed or pending requests and recent WebSocket frames (native also fills consoleErrors); unavailable and dropped list the parts that are missing.`,
      inputSchema: obj({ pageUrl, steps: z.array(stepSchema).min(1).max(20), totalTimeoutMs: z.number().int().min(1_000).max(120_000).optional(), evidence: z.boolean().optional() }),
      annotations: realInput,
    }, async input => {
      try {
        const page = await browser.page(input.pageUrl);
        const flat = input.steps.flatMap(step => step.do === 'repeat' ? step.steps : [step]);
        const waitsForRequest = (step: (typeof flat)[number]) => step.do === 'wait_network' || step.do === 'wait_for' && step.conditions.some(item => item.on === 'network');
        if (!imageBaselines && input.steps.some(step => step.do === 'assert_screenshot')) throw new InspectorError('BASELINE_DISABLED', 'assert_screenshot reads baseline images: start the server with --baseline-dir <path>');
        const needsData = flat.some(step => waitsForRequest(step) || step.do === 'wait_frame' || step.do === 'assert_no_errors');
        if (needsData && !options.allowBrowserData) throw new InspectorError('BROWSER_DATA_DISABLED', 'wait_network, wait_frame, wait_for network conditions, and assert_no_errors read browser data: start the server with --allow-browser-data');
        const totalTimeoutMs = input.totalTimeoutMs ?? 60_000;
        const net: NetCursor = { after: 0, matched: new Set(), errors: 0, frames: new Map(), taken: new Set() };
        if (input.steps.some(step => step.do === 'assert_no_errors')) {
          if (!web) throw new InspectorError('BROWSER_DATA_DISABLED', 'assert_no_errors reads the browser console: it is not available for native runtimes');
          net.errors = ((await answerWithin(consoleMessages(page, { types: ['error', 'pageerror'], limit: 1 }), Math.min(5_000, totalTimeoutMs))) as { matched: number }).matched;
        }
        // Take the cursor before the first step so the request a click fires is already newer than it.
        // wait_stable reads requests too, and native capture only starts with the first read.
        const firstWait = flat.find(step => waitsForRequest(step) || step.do === 'wait_frame' || step.do === 'wait_stable' && options.allowBrowserData) as { timeoutMs?: number | undefined } | undefined;
        const evidenceData = !!input.evidence && !!options.allowBrowserData;
        const takeCursors = async (budget: number) => {
          const end = Date.now() + budget;
          const rows = await listRequests(page, budget);
          net.after = rows.reduce((max, row) => Math.max(max, row.id), 0);
          // Native rows include the sockets with their frame counts; web rows here do not.
          if (evidenceData || flat.some(step => step.do === 'wait_frame')) {
            for (const socket of web ? await answerWithin(recordedSockets(page), Math.max(end - Date.now(), 1)) : rows.filter(row => row.resourceType === 'websocket').map(row => ({ id: row.id, framesSeen: row.frames ?? 0 }))) net.frames.set(socket.id, socket.framesSeen);
          }
        };
        // Only evidence needs this read: its failure costs those parts, not the flow, and happens before the flow clock starts.
        let noCursor: string | undefined;
        if (evidenceData && !firstWait) {
          await takeCursors(Math.min(5_000, totalTimeoutMs)).catch(error => { noCursor = `not read at flow start: ${redactText(error instanceof Error ? error.message.split('\n')[0]! : 'failed', 300)}`; });
        }
        const deadline = Date.now() + totalTimeoutMs;
        // The first read is part of the first wait: a silent inspector must not hold a short step for the whole flow budget. Floor as for the polls.
        if (firstWait) await takeCursors(Math.min(Math.max(firstWait.timeoutMs ?? 5_000, 1_000), totalTimeoutMs));
        const results: Array<Record<string, unknown>> = [];
        const images: ImageBlock[] = [];
        let failedAt: number | undefined;
        for (const [i, step] of input.steps.entries()) {
          const started = Date.now();
          // Only a click's text names its target; a type step's text is what gets typed (maybe a password) and must never be echoed.
          const label = step.do === 'wait_network' ? { target: step.urlContains } : step.do === 'wait_frame' ? (step.urlContains ? { target: redactText(step.urlContains) } : {}) : step.do === 'click' ? { target: step.uuid ?? step.path ?? step.text } : 'uuid' in step || 'path' in step ? { target: (step as Target).uuid ?? (step as Target).path } : {};
          if (started >= deadline) { results.push({ i, do: step.do, ...label, ok: false, ms: 0, reason: 'totalTimeoutMs exceeded' }); failedAt = i; break; }
          try {
            const { detail, ...result } = await sceneDeadline.run(deadline, () => runStep(page, step, deadline, net));
            // Only a successful screenshot step has a detail: its image moves to its own block and the value keeps the block number.
            let value = step.do === 'screenshot' && detail ? { ...takeImage(detail as Shot, images), image: images.length } : detail;
            const { diff, ...compared } = (step.do === 'assert_screenshot' ? detail : {}) as { diff?: Image };
            if (diff) {
              // The diff gets what earlier images leave after 40,000 bytes kept for text.
              const room = Math.min(50_000, RESPONSE_CEILING - 40_000 - images.reduce((sum, image) => sum + image.data.length, 0));
              const shot = room >= 1_000 ? shotOf(diff, room) : undefined;
              value = { ...compared, ...(shot?.captured ? { ...takeImage(shot, images), image: images.length } : {}) };
            }
            results.push({ i, do: step.do, ...label, ...result, ...(['read', 'wait_property', 'assert', 'repeat', 'screenshot', 'set_property', 'wait_network', 'wait_frame', 'wait_for', 'wait_stable', 'advance_time', 'frame_profile', 'assert_screenshot'].includes(step.do) ? { value } : {}), ms: Date.now() - started });
          } catch (error) {
            const failed = failure(error).structuredContent as { code: string; message: string };
            results.push({ i, do: step.do, ...label, ok: false, ms: Date.now() - started, reason: `${failed.code}: ${failed.message}` });
          }
          if (results[i]!.ok === false) { failedAt = i; break; }
        }
        // A failed flow usually needs the page's own errors next; attach them (redacted) instead of costing another call.
        let consoleErrors: unknown;
        if (failedAt !== undefined && web && options.allowBrowserData) {
          consoleErrors = await answerWithin(consoleMessages(page, { types: ['error', 'pageerror'], limit: 5 }), 5_000).then(result => (result as { messages: unknown }).messages, () => undefined);
        }
        const result = { completed: failedAt === undefined, ...(failedAt === undefined ? {} : { failedAt }), steps: results, notRun: input.steps.length - results.length, ...(consoleErrors ? { consoleErrors } : {}) };
        // Frame text is server-controlled: up to 20 waits of 2,000 multi-byte characters can pass the response ceiling.
        if (!fitsResponse(result)) for (const entry of results) if (entry.do === 'wait_frame' && entry.value) entry.value = { ...entry.value as object, data: '[dropped: response limit]' };
        if (!input.evidence || failedAt === undefined) return withImages(response(result), images);
        return await sceneDeadline.run(0, () => withEvidence(page, result, images, net, flat.flatMap(step => step.do === 'type' ? [step.text] : []), noCursor));
      } catch (error) {
        return failure(error);
      }
    });

    if (web) server.registerTool('cocos_analyze_batches', {
      description: 'Capture the 2D draw batches of the next rendered frame: the node that starts each batch and why the previous batch broke (TEXTURE, MATERIAL, MASK, STENCIL, LAYER, BUFFER, MODEL, MIDDLEWARE, ...). Wraps engine batcher methods for that one frame only; the game must be running. tintMs overlays each batch\'s nodes in its own color for that long.',
      inputSchema: obj({ pageUrl, limit: z.number().int().min(1).max(500).optional(), tintMs: z.number().int().min(100).max(30_000).optional() }),
      annotations: { ...runtimeMutation, idempotentHint: false },
    }, input => execute({ action: 'analyzeBatches', limit: input.limit, tintMs: input.tintMs }, input.pageUrl));

    server.registerTool('cocos_event_trace', {
      description: 'Count Node events (emit calls) per event name and node for a bounded window, to find event storms such as a TRANSFORM_CHANGED or custom event fired every frame. Wraps Node.prototype.emit for durationMs and restores it; arguments are never recorded.',
      inputSchema: obj({ pageUrl, durationMs: z.number().int().min(100).max(10_000).optional(), limit: z.number().int().min(1).max(200).optional() }),
      annotations: { ...runtimeMutation, idempotentHint: false },
    }, input => execute({ action: 'eventTrace', durationMs: input.durationMs, limit: input.limit }, input.pageUrl));

    for (const action of ['pause', 'resume'] as const) {
      server.registerTool(`cocos_${action}`, {
        description: `${action === 'pause' ? 'Pause' : 'Resume'} the Cocos director through its public API.`,
        inputSchema: obj({ pageUrl }),
        annotations: runtimeMutation,
      }, input => execute({ action }, input.pageUrl));
    }

    if (web) server.registerTool('cocos_step_frame', {
      description: 'Advance a paused Cocos game by fixed-delta frames through cc.game.step; requires cocos_pause first.',
      inputSchema: obj({ pageUrl, frames: z.number().int().min(1).max(60).optional() }),
      annotations: { ...runtimeMutation, idempotentHint: false },
    }, input => execute({ action: 'stepFrame', frames: input.frames }, input.pageUrl));

    server.registerTool('cocos_set_time_scale', {
      description: 'Speed up or slow down the whole game by scaling the delta time of every frame (components, scheduler, tweens, animation, physics). 1 restores normal speed; omit scale to read it.',
      inputSchema: obj({ pageUrl, scale: z.number().gt(0).max(100).optional() }),
      annotations: runtimeMutation,
    }, input => execute({ action: 'timeScale', scale: input.scale }, input.pageUrl));

    server.registerTool('cocos_show_stats', {
      description: 'Show or hide the Cocos profiler overlay (FPS, draw calls, triangles) through the public profiler API.',
      inputSchema: obj({ pageUrl, visible: z.boolean() }),
      annotations: runtimeMutation,
    }, input => execute({ action: 'showStats', visible: input.visible }, input.pageUrl));

    if (web) server.registerTool('cocos_emulate_device', {
      description: 'Also the way to reload the page: {"reload": true} alone reloads the game in the same tab, and the game boots again afterwards, so a COCOS_NOT_FOUND right after it means call again. Otherwise emulates a mobile device (viewport, DPR, touch, user agent, orientation) and optionally slows the CPU or network (preset `network` such as offline or slow-3g, plus custom latencyMs, downloadKbps, uploadKbps; packet loss is not supported by Chrome for HTTP), like the Chrome device toolbar. Settings merge across calls and last until reset or server disconnect; reload also lets the game re-detect touch and user agent.',
      inputSchema: obj({
        pageUrl,
        reset: z.boolean().optional(),
        preset: z.enum(devicePresetNames).optional(),
        width: z.number().int().min(200).max(4_000).optional(),
        height: z.number().int().min(200).max(4_000).optional(),
        deviceScaleFactor: z.number().min(1).max(4).optional(),
        mobile: z.boolean().optional(),
        orientation: z.enum(['portrait', 'landscape']).optional(),
        cpuSlowdown: z.number().min(1).max(20).optional(),
        network: z.enum(networkProfileNames).optional(),
        latencyMs: z.number().min(0).max(60_000).optional(),
        downloadKbps: z.number().min(1).max(1_000_000).optional(),
        uploadKbps: z.number().min(1).max(1_000_000).optional(),
        reload: z.boolean().optional(),
      }).strict()
        .refine(value => (value.width === undefined) === (value.height === undefined), 'Provide width and height together')
        .refine(value => !(value.preset && value.width !== undefined), 'Provide preset or width and height, not both')
        .refine(value => value.width !== undefined || (value.deviceScaleFactor === undefined && value.mobile === undefined), 'deviceScaleFactor and mobile need width and height')
        .refine(value => !value.reset || Object.keys(value).every(key => ['pageUrl', 'reset', 'reload'].includes(key)), 'reset accepts only pageUrl and reload'),
      annotations: { ...runtimeMutation, idempotentHint: false },
    }, async input => {
      try {
        return response(await emulateDevice(await browser.page(input.pageUrl), input));
      } catch (error) {
        return failure(error);
      }
    });
  }

  server.registerTool('cocos_explain_click', {
    description: 'Explain whether a tap on a node (or at viewport x/y) reaches it, replaying the engine touch dispatch order without dispatching: which node would claim the touch, the hit stack, and reasons such as INACTIVE, BUTTON_NOT_INTERACTABLE, BLOCKED_BY_BLOCK_INPUT_EVENTS, COVERED_BY_OTHER_NODE, NO_TOUCH_LISTENER, or OUTSIDE_VIEWPORT.',
    inputSchema: obj({ pageUrl, ...target, x: z.number().min(0).max(20_000).optional(), y: z.number().min(0).max(20_000).optional() }).strict()
      .refine(value => (value.x === undefined) === (value.y === undefined), 'Provide x and y together')
      .refine(value => value.x !== undefined
        ? value.uuid === undefined && value.path === undefined
        : oneTarget(value), 'Provide uuid, path, or x and y'),
    annotations: readOnly,
  }, input => input.uuid === undefined && input.path === undefined
    ? execute({ action: 'explainClick', x: input.x, y: input.y }, input.pageUrl)
    : executeNode(input, uuid => ({ action: 'explainClick', uuid, x: input.x, y: input.y })));

  server.registerTool('cocos_list_interactables', {
    description: 'List the Button, Toggle, EditBox, and Slider nodes a tap can reach right now, each with uuid, path, type, visible text (EditBox: placeholder only, never typed content), and the viewport point to tap. total counts every reachable one; blocked counts the rejected ones by reason (use cocos_explain_click on a node to see why). Narrow with pathPrefix when truncated. ScrollView, PageView, and custom input listeners are not listed. Nothing is dispatched.',
    inputSchema: obj({ pageUrl, pathPrefix: blank(z.string().min(1).max(10_000)), limit: z.number().int().min(1).max(200).optional() }),
    annotations: readOnly,
  }, input => execute({ action: 'listInteractables', pathPrefix: input.pathPrefix, limit: input.limit }, input.pageUrl));

  server.registerTool('cocos_listener_report', {
    description: 'Report scheduler timers, update callbacks, tweens, and director/game/view listeners that outlive their owner: those on destroyed or detached nodes and components, and unowned ones (arrow functions, bind(this), plain objects) the engine can never purge, grouped by event and name with counts. Compare two calls around opening and closing a popup; a growing count is a leak.',
    inputSchema: obj({ pageUrl, limit: z.number().int().min(1).max(500).optional() }),
    annotations: readOnly,
  }, input => execute({ action: 'listenerReport', limit: input.limit }, input.pageUrl));

  for (const [name, action, description] of [
    ['cocos_explain_visibility', 'explainVisibility', 'Explain why a node is not visible: inactive ancestors, disabled or transparent renderer, missing spriteFrame, empty Label, zero opacity/scale/size, a layer no active camera renders, outside the viewport, clipped by a Mask, or possibly covered by an opaque Sprite. Returns reasons (definite) and warnings (possible) without changing anything.'],
    ['cocos_explain_layout', 'explainLayout', 'Explain why a node has its size and position: its Widget edges and align mode, a parent Layout that places or resizes it, Label/Sprite size modes, ancestor scale, and the resulting viewport rectangle. Pair with cocos_emulate_device to compare resolutions.'],
  ] as const) {
    server.registerTool(name, {
      description,
      inputSchema: obj({ pageUrl, ...target }).refine(oneTarget, oneTargetMessage),
      annotations: readOnly,
    }, input => executeNode(input, uuid => ({ action, uuid }) as BridgeRequest));
  }

  server.registerTool('cocos_animation_report', {
    description: 'List what is animating now: Animation components with playing states (speed, wrap mode, time), Spine/DragonBones components with their current animation, and tween targets with action counts. Read-only; nothing is played or stopped.',
    inputSchema: obj({ pageUrl, limit: z.number().int().min(1).max(500).optional() }),
    annotations: readOnly,
  }, input => execute({ action: 'animationReport', limit: input.limit }, input.pageUrl));

  server.registerTool('cocos_frame_profile', {
    description: 'Sample real frames for a while and report frame time (avg, p50, p95, max), fps, spike count, the worst frames, and draw call and triangle ranges. Needs the game running (not paused). Subscribes to the director for the sample window only. Pass budget (minFps, maxP95Ms, maxFrameMs, maxDrawCalls, maxSpikes) to also get a pass/fail verdict with the violations.',
    inputSchema: obj({ pageUrl, frames: z.number().int().min(2).max(600).optional(), timeoutMs: z.number().int().min(100).max(30_000).optional(), budget: budgetSchema.optional() }),
    annotations: { ...readOnly, idempotentHint: false },
  }, input => run(async () => {
    const profile = await runBridge(await browser.page(input.pageUrl), { action: 'frameProfile', frames: input.frames, timeoutMs: input.timeoutMs });
    return input.budget ? { ...(profile as object), budget: checkBudget(profile, input.budget) } : profile;
  }));

  server.registerTool('cocos_dynamic_atlas', {
    description: 'Report the Cocos dynamic atlas: config, each atlas page with its packed textures, positions, fill ratio, and GPU bytes, plus why visible sprites stayed out of it (DISABLED, COMPRESSED, TOO_LARGE, FILTER, NOT_PACKABLE, ATLAS_FULL, ...).',
    inputSchema: obj({ pageUrl, limit: z.number().int().min(1).max(500).optional() }),
    annotations: readOnly,
  }, input => execute({ action: 'dynamicAtlas', limit: input.limit }, input.pageUrl));

  server.registerTool('cocos_asset_report', {
    description: 'List assets held in the Cocos asset cache with type, refCount, bundle, texture GPU bytes, and which scene nodes use them; unused marks assets no active renderer references. Compare two calls (before and after a scene or popup closes) to find leaks.',
    inputSchema: obj({ pageUrl, type: blank(z.string().min(1).max(120)), unusedOnly: z.boolean().optional(), limit: z.number().int().min(1).max(500).optional() }),
    annotations: readOnly,
  }, input => execute({ action: 'assetReport', type: input.type, unusedOnly: input.unusedOnly, limit: input.limit }, input.pageUrl));

  if (options.allowRecording) {
    server.registerTool('cocos_start_recording', {
      description: `Start recording the selected Cocos ${web ? 'browser page through Chromium CDP' : 'Android display through adb screenrecord'}. Only one recording may run per server. The MP4 is written under the server-controlled recording directory; fileName may choose only its base name.`,
      inputSchema: obj({ pageUrl, fileName: blank(z.string().min(5).max(124).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\.mp4$/)) }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, input => run(async () => recording.start(await browser.page(input.pageUrl), input.fileName)));

    server.registerTool('cocos_stop_recording', {
      description: 'Stop the active recording, finalize its MP4, and return the local absolute file path. pageUrl, when supplied, must match the recorded page.',
      inputSchema: obj({ pageUrl }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, input => run(async () => recording.stop(input.pageUrl)));
  }

  if (options.launcher && web) {
    const launcher = options.launcher;
    server.registerTool('cocos_open_page', {
      description: 'Open a loopback game URL in Chrome and return the page URL to pass as pageUrl. Starts a dedicated Chrome with a throwaway profile when none is running on the CDP endpoint; otherwise opens a new tab in it. Only the URL is configurable.',
      inputSchema: obj({ url: z.url() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    }, async input => {
      try {
        const { page, launched } = await launcher.open(input.url);
        return response({ pageUrl: sanitizeUrl(page.url()), launched });
      } catch (error) {
        return failure(error);
      }
    });

    server.registerTool('cocos_close_page', {
      description: 'Close a page opened by cocos_open_page. The Chrome this server started exits with its last page. Pages and browsers it did not open are refused.',
      inputSchema: obj({ pageUrl: z.url() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    }, async input => {
      try {
        return response(await launcher.closePage(input.pageUrl));
      } catch (error) {
        return failure(error);
      }
    });
  }

  if (options.allowMethodCall) {
    // Not finiteNumber: method arguments include bitmasks such as node layers (1 << 25), which that +-1e6 transform bound rejects.
    const jsonValue: z.ZodType<unknown> = z.lazy(() => z.union([z.null(), z.boolean(), z.number().finite(), z.string().max(10_000), z.array(jsonValue).max(100), z.record(z.string().max(200), jsonValue)]));
    // Count argument values (including containers), with each top-level argument at depth 1.
    const jsonValueSchema = { anyOf: [{ type: 'null' }, { type: 'boolean' }, { type: 'number' }, { type: 'string', maxLength: 10_000 }, { type: 'array', maxItems: 100, items: { $ref: '#/$defs/methodJsonValue' } }, { type: 'object', propertyNames: { maxLength: 200 }, additionalProperties: { $ref: '#/$defs/methodJsonValue' } }] };
    const boundedArgs = z.array(z.unknown()).max(20).refine(args => {
      const pending = args.map(value => ({ value, depth: 1 }));
      let count = 0;
      while (pending.length) {
        const { value, depth } = pending.pop()!;
        if (++count > 1_000 || depth > 10) return false;
        if (value !== null && typeof value === 'object') {
          for (const child of Object.values(value)) {
            pending.push({ value: child, depth: depth + 1 });
            if (count + pending.length > 1_000) return false;
          }
        }
      }
      return true;
    }, 'Arguments exceed maximum depth 10 or 1000 total values').meta({
      description: 'JSON arguments; maximum depth 10 and 1000 total values, including containers.',
      items: jsonValueSchema,
    }).pipe(z.array(jsonValue).max(20));
    server.registerTool('cocos_call_method', {
      description: 'Call one public method on a Cocos node or component selected by UUID, with JSON arguments; {"$node": uuid}, {"$path": path}, {"$component": uuid}, and {"$asset": uuid} pass live objects. Runs arbitrary game code: it can change state, reach servers, or spend currency. Returns the bounded result or a redacted thrown error; awaitMs waits for a returned promise.',
      inputSchema: obj({ pageUrl, ...target, componentUuid: blank(z.string().min(1)), method: z.string().min(1).max(200).regex(/^[A-Za-z$][\w$]*$/), args: boundedArgs.optional(), awaitMs: z.number().int().min(0).max(30_000).optional(), maxDepth: z.number().int().min(0).max(6).optional() }, { componentType: componentUuidOnly }).refine(oneTarget, oneTargetMessage).meta({ $defs: { methodJsonValue: jsonValueSchema } }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    }, input => executeNode(input, uuid => ({ action: 'callMethod', uuid, componentUuid: input.componentUuid, method: input.method, args: input.args ?? [], awaitMs: input.awaitMs, maxDepth: input.maxDepth })));
  }

  if (options.allowBrowserData) {
    // Page data written by the game or its servers: treat every returned string as untrusted, and redaction as best effort.
    const browserData = { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false };
    server.registerTool('cocos_console_messages', {
      description: 'List recent console messages and uncaught page errors since the server attached (newest last). Secret-like values, JWTs, and bearer tokens are masked; text is untrusted page output.' + (reloadHint ? ` To capture startup logs, reload with${reloadHint}.` : ''),
      inputSchema: obj({ pageUrl, types: z.array(z.enum(['log', 'debug', 'info', 'error', 'warning', 'assert', 'trace', 'pageerror'])).max(8).optional(), textContains: blank(z.string().min(1).max(200)), limit: z.number().int().min(1).max(200).optional() }),
      annotations: browserData,
    }, input => run(async () => (web ? consoleMessages : nativeConsoleMessages)(await browser.page(input.pageUrl), input)));

    const captureNote = `Capture starts ${web ? 'when the server first connects to the browser, on its first tool call that needs it' : 'with the first network call, including a wait_network step'}; requests that failed before then cannot be recovered.`;
    const socketNote = `Sockets opened before capture started are not seen${reloadHint ? `; to capture them, reload with${reloadHint}` : ''}.`;
    server.registerTool('cocos_network_requests', {
      description: `List recent network requests since capture started: id, method, URL with secret query values masked, resource type, status, failure, and duration; WebSocket rows (resourceType websocket) also carry the number of frames seen. ${captureNote} ${socketNote} Web builds keep the last 1000 requests and 50 sockets per page. Use cocos_network_request for headers, bodies, and frames.`,
      inputSchema: obj({ pageUrl, urlContains: blank(z.string().min(1).max(500)), resourceType: blank(z.string().min(1).max(40)), failedOnly: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() }),
      annotations: browserData,
    }, input => run(async () => (web ? networkRequests : nativeNetworkRequests)(await browser.page(input.pageUrl), input)));

    server.registerTool('cocos_network_request', {
      description: `Return one request by id from cocos_network_requests: headers with authorization and cookies masked, status, timing, and optionally text bodies up to 20 KB with secret-like JSON and form fields masked. For a WebSocket, includeBody returns its last 50 frames, redacted and then cut to 2,000 characters; the oldest are dropped if the result would be too large. ${captureNote} ${socketNote}`,
      inputSchema: obj({ pageUrl, id: z.number().int().min(1), includeBody: z.boolean().optional() }),
      annotations: browserData,
    }, input => run(async () => (web ? networkRequest : nativeNetworkRequest)(await browser.page(input.pageUrl), input.id, input.includeBody ?? false)));

    server.registerTool('cocos_storage', {
      description: 'Read localStorage or sessionStorage entries, or cookie names and attributes for the page. Secret-like keys and every cookie value are masked; JSON values are masked by key.',
      inputSchema: obj({ pageUrl, area: z.enum(['local', 'session', 'cookies'], 'area must be one of: local, session, cookies'), keyContains: blank(z.string().min(1).max(200)), limit: z.number().int().min(1).max(500).optional() }, { action: 'not supported: this tool only reads; choose area: local, session, or cookies' }),
      annotations: browserData,
    }, input => run(async () => storage(await browser.page(input.pageUrl), input.area, input.keyContains, input.limit)));
  }

  if (web) server.registerTool('cocos_get_selection', {
    description: 'Return the node the user last Alt+clicked on the game canvas. The first call installs the picker; Alt+clicks are kept from the game, other input is untouched. disable removes the picker, overlay, and selection.',
    inputSchema: obj({ pageUrl, disable: z.boolean().optional() }),
    // Installs a page-level listener and DOM overlay only; never touches the Cocos graph.
    annotations: { ...readOnly, readOnlyHint: false },
  }, input => execute({ action: 'selection', disable: input.disable }, input.pageUrl));

  if (web) server.registerTool('cocos_highlight_node', {
    description: 'Temporarily draw a pointer-transparent DOM overlay around one Cocos UI node.',
    inputSchema: obj({ pageUrl, ...target, durationMs: z.number().int().min(100).max(10_000).optional() }).refine(oneTarget, oneTargetMessage),
    annotations: temporaryMutation,
  }, input => executeNode(input, uuid => ({ action: 'highlightNode', uuid, durationMs: input.durationMs })));

  // Agents guess parameter names and pass both uuid and path. Normalize the arguments before the strict schema runs, so the schemas stay strict.
  // ponytail: reads the SDK's private tool registry and call handler (no public hook for pre-validation); revisit when the SDK adds one.
  type ToolCall = { params: { name: string; arguments?: Record<string, unknown> } };
  type ToolResult = { content?: unknown[] };
  const registry = (server as unknown as { _registeredTools: Record<string, { inputSchema?: { shape?: Record<string, unknown> }; description?: string }> })._registeredTools;
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, (request: ToolCall, extra: unknown) => Promise<ToolResult>> })._requestHandlers;
  const callTool = handlers.get('tools/call')!;
  const idNote = ' Node.N and Comp.N ids are runtime-assigned and change on reload or scene switch: re-resolve by path.';
  for (const tool of Object.values(registry)) if (tool.inputSchema?.shape?.['uuid'] && tool.description) tool.description += idNote;
  handlers.set('tools/call', async (request, extra) => {
    const shape = registry[request.params.name]?.inputSchema?.shape;
    const given = request.params.arguments;
    if (!shape || !given || typeof given !== 'object' || Array.isArray(given)) return callTool(request, extra);
    const args = { ...given };
    const notes: string[] = [];
    const present = (key: string) => args[key] !== undefined && args[key] !== '';
    for (const [guess, reals] of Object.entries(keyGuesses)) {
      const real = reals[0]!;
      if (reals.length !== 1 || guess in shape || !(real in shape) || !(guess in args) || present(real)) continue;
      let value = args[guess];
      delete args[guess];
      if (real === 'types') value = (Array.isArray(value) ? value : [value]).map(item => item === 'warn' ? 'warning' : item);
      args[real] = value;
      notes.push(`${guess} was read as ${real}; use ${real}`);
    }
    if (shape['uuid'] && shape['path'] && request.params.name !== 'cocos_find_node' && present('uuid') && present('path')) {
      delete args['path'];
      notes.push('uuid and path were both given; used uuid and ignored path');
    }
    if (typeof args['uuid'] === 'string' && args['uuid'].startsWith('Comp.')) {
      return failure(new InspectorError('NODE_NOT_FOUND', `${args['uuid']} is a component id, not a node id${shape['componentUuid'] ? '; pass it as componentUuid together with the node uuid or path' : '; pass the uuid or path of the node that owns it'}`)) as ToolResult;
    }
    const result = await callTool({ ...request, params: { ...request.params, arguments: args } }, extra);
    if (notes.length && Array.isArray(result.content)) result.content.push({ type: 'text', text: `Note: ${notes.join('; ')}` });
    return result;
  });

  return server;
}
