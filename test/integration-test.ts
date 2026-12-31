import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer as createHttpServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, normalize, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { BrowserConnection } from '../src/browser.js';
import { createServer } from '../src/server.js';

// Each version is a vendored Web Mobile debug build of fixture/ (see docs/COMPATIBILITY.md).
const creatorVersions = ['3.7.4', '3.8.3', '3.8.8'];
const productionFixtureRoot = resolve('test/fixtures/cocos-3.8.8-production');
const contentTypes: Record<string, string> = {
  '.bin': 'application/octet-stream',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mem': 'application/octet-stream',
  '.wasm': 'application/wasm',
};

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
}

function createFixtureServer(root: string, engineOverride?: string): Server {
  return createHttpServer(async (request, response) => {
    try {
      const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
      // A fake game API so browser data tools see a JSON response carrying a token.
      if (pathname === '/api/login') {
        response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=server-session-secret; Path=/' });
        response.end(JSON.stringify({ user: 'bob', accessToken: 'response-token-secret', level: 7 }));
        return;
      }
      if (engineOverride && pathname === '/cocos2d-js-min.js') {
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        response.end(await readFile(engineOverride));
        return;
      }
      const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const file = normalize(join(root, relative));
      if (file !== root && !file.startsWith(`${root}${sep}`)) throw new Error('Invalid fixture path');
      if (!(await stat(file)).isFile()) throw new Error('Fixture path is not a file');
      response.writeHead(200, { 'content-type': contentTypes[extname(file)] ?? 'application/octet-stream' });
      response.end(await readFile(file));
    } catch {
      response.writeHead(404).end('Not found');
    }
  });
}

async function fixtureFiles(root: string, directory = root): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async entry => entry.isDirectory() ? fixtureFiles(root, join(directory, entry.name)) : [relative(root, join(directory, entry.name)).replaceAll('\\', '/')]));
  return nested.flat().sort();
}

async function verifyProductionFixture(): Promise<void> {
  const provenance = JSON.parse(await readFile(join(productionFixtureRoot, 'fixture-production-provenance.json'), 'utf8')) as { artifact: { creatorVersion: string; platform: string; debug: boolean; sourceMaps: boolean; fileCount: number } };
  assert.deepEqual(provenance.artifact, {
    path: 'build/inspector-web-production',
    platform: 'web-mobile',
    creatorVersion: '3.8.8',
    debug: false,
    sourceMaps: false,
    entryScene: 'db://assets/scenes/InspectorTest.scene',
    fileCount: 41,
    checksumFile: 'build-production-checksums.sha256',
    checksumAlgorithm: 'SHA256',
    checksumExclusions: ['**/*.map', 'manual-check.png'],
  });
  const expected = new Map((await readFile(join(productionFixtureRoot, 'build-production-checksums.sha256'), 'utf8')).replace(/^﻿/, '').trim().split(/\r?\n/).map(line => [line.slice(66), line.slice(0, 64)]));
  const files = (await fixtureFiles(productionFixtureRoot)).filter(file => !['README.md', 'COCOS-ENGINE-LICENSE.md', 'build-production.json', 'build-production-checksums.sha256', 'fixture-production-provenance.json'].includes(file));
  assert.deepEqual(files, [...expected.keys()].sort());
  for (const file of files) assert.equal(createHash('sha256').update(await readFile(join(productionFixtureRoot, file))).digest('hex'), expected.get(file), file);
}

async function reservePort(): Promise<number> {
  const server = createHttpServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

async function waitForCdp(port: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch {
      // Chromium may not have opened the debugging socket yet.
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
  }
  throw new Error(`Chromium CDP endpoint did not become ready on port ${port}`);
}

async function launchBrowser(cdpPort: number, userDataDir: string): Promise<{ browser: Browser; context: BrowserContext }> {
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: true,
    viewport: { width: 1280, height: 720 },
    args: [`--remote-debugging-address=127.0.0.1`, `--remote-debugging-port=${cdpPort}`],
  });
  await waitForCdp(cdpPort);
  return { browser: context.browser()!, context };
}

async function waitForFixture(page: Page): Promise<void> {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.waitForFunction(() => {
    const root = globalThis as typeof globalThis & { cc?: { director?: { getScene?: () => { name?: string } } } };
    return root.cc?.director?.getScene?.()?.name === 'InspectorTest';
  }, undefined, { timeout: 20_000 }).catch(error => {
    throw new Error(`Cocos fixture did not become ready: ${error instanceof Error ? error.message : String(error)}${errors.length ? `; page errors: ${errors.join(' | ')}` : ''}`);
  });
}

function structured(result: Awaited<ReturnType<Client['callTool']>>): Record<string, any> {
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.ok(result.structuredContent);
  return result.structuredContent;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<Record<string, any>> {
  return structured(await client.callTool({ name, arguments: args }));
}

// Screenshot results carry no structuredContent: metadata is the text block, the picture is the image block.
async function captureCall(client: Client, args: Record<string, unknown>): Promise<Record<string, any>> {
  const result = await client.callTool({ name: 'cocos_capture_node', arguments: args }) as any;
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
  assert.equal(result.structuredContent, undefined);
  assert.deepEqual(result.content.map((block: any) => block.type), ['text', 'image']);
  const meta = JSON.parse(result.content[0].text);
  assert.equal(meta.data, undefined);
  assert.equal(result.content[1].mimeType, meta.mimeType);
  return { ...meta, data: result.content[1].data };
}

test('production fixture checksum and live Cocos canaries pass', { timeout: 90_000 }, async () => {
  await verifyProductionFixture();
  const fixtureServer = createFixtureServer(productionFixtureRoot);
  const fixturePort = await listen(fixtureServer);
  const cdpPort = await reservePort();
  const profileRoot = await mkdtemp(join(tmpdir(), 'cocos-web-inspector-production-'));
  let launched: { browser: Browser; context: BrowserContext } | undefined;
  const browserConnection = new BrowserConnection(`http://127.0.0.1:${cdpPort}`);
  const server = createServer(browserConnection, { allowRuntimeMutation: true, allowMethodCall: true });
  const client = new Client({ name: 'production-integration-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pageUrl = `http://127.0.0.1:${fixturePort}/`;
  try {
    launched = await launchBrowser(cdpPort, profileRoot);
    const page = launched.context.pages()[0] ?? await launched.context.newPage();
    await page.goto(pageUrl);
    await waitForFixture(page);
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tree = await call(client, 'cocos_scene_tree', { pageUrl, maxDepth: 6, maxNodes: 50 });
    assert.equal(tree.scene.name, 'InspectorTest');
    const panel = await call(client, 'cocos_find_node', { pageUrl, path: '/InspectorTest/Canvas/Panel' });
    const panelUuid = panel.matches[0]?.uuid as string;
    assert.ok(panelUuid);
    const components = await call(client, 'cocos_get_components', { pageUrl, uuid: panelUuid });
    // Release builds minify engine constructor names; component types must still read as Cocos class names.
    assert.deepEqual(components.components.map((component: { type: string }) => component.type), ['UITransform', 'InspectorFixture']);
    const componentUuid = components.components[1]?.uuid as string;
    assert.ok(componentUuid);
    const buttonUuid = (await call(client, 'cocos_find_node', { pageUrl, componentType: 'Button' })).matches[0]?.uuid as string;
    assert.ok(buttonUuid, 'componentType search must match minified engine components');
    const button = (await call(client, 'cocos_get_node_bounds', { pageUrl, uuid: buttonUuid })).viewport;
    assert.equal((await call(client, 'cocos_get_selection', { pageUrl })).selection, null);
    await page.keyboard.down('Alt');
    await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
    await page.keyboard.up('Alt');
    assert.equal((await call(client, 'cocos_get_selection', { pageUrl })).selection.node.uuid, buttonUuid);
    assert.deepEqual((await call(client, 'cocos_show_stats', { pageUrl, visible: true })).after, { visible: true });
    const properties = await call(client, 'cocos_get_properties', { pageUrl, uuid: panelUuid, componentUuid, maxDepth: 3 });
    assert.equal(properties.properties.title, 'Inspector fixture');
    assert.equal(properties.properties.count, 42);
    assert.equal(properties.properties.featureEnabled, true);
    assert.equal(properties.properties.details.category, 'manual-test');
    assert.deepEqual(properties.properties.staleNode, { $type: 'Node', uuid: properties.properties.staleNode?.uuid, destroyed: true });
    assert.equal(JSON.stringify(properties).includes('must-not-be-returned'), false);
    assert.equal(JSON.stringify(properties).includes('Property getter was invoked'), false);
    assert.equal((await call(client, 'cocos_set_node_active', { pageUrl, uuid: panelUuid, active: false })).after.active, false);
    assert.equal((await call(client, 'cocos_set_node_active', { pageUrl, uuid: panelUuid, active: true })).after.active, true);
    // Release builds strip asset names but keep classes and fields; atlas and asset reports must still read them.
    assert.equal((await call(client, 'cocos_dynamic_atlas', { pageUrl })).available, true);
    const releaseAssets = await call(client, 'cocos_asset_report', { pageUrl, limit: 500 });
    assert.ok(releaseAssets.assets.some((asset: { type: string; status: string }) => asset.type === 'SpriteFrame' && asset.status === 'used'), JSON.stringify(releaseAssets.byType));
    assert.equal(releaseAssets.assets.filter((asset: { status: string }) => asset.status === 'unused').length, 0);
  } finally {
    await Promise.allSettled([client.close(), server.close(), browserConnection.close(), launched?.context.close() ?? Promise.resolve()]);
    await closeServer(fixtureServer).catch(() => undefined);
    await rm(profileRoot, { recursive: true, force: true });
  }
});

test('live Chromium saves a screenshot baseline and reports a moved node', { timeout: 90_000 }, async () => {
  const fixtureServer = createFixtureServer(resolve('test/fixtures/cocos-3.8.8'));
  const pageUrl = `http://127.0.0.1:${await listen(fixtureServer)}/`;
  const cdpPort = await reservePort();
  const root = await mkdtemp(join(tmpdir(), 'cocos-web-inspector-baseline-'));
  const baselineDir = join(root, 'baselines');
  await mkdir(baselineDir);
  let launched: { browser: Browser; context: BrowserContext } | undefined;
  const browserConnection = new BrowserConnection(`http://127.0.0.1:${cdpPort}`);
  const server = createServer(browserConnection, { allowRuntimeMutation: true, baselineDir });
  const client = new Client({ name: 'baseline-integration-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    launched = await launchBrowser(cdpPort, join(root, 'profile'));
    const page = launched.context.pages()[0] ?? await launched.context.newPage();
    await page.goto(pageUrl);
    await waitForFixture(page);
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    // The debug build's stats overlay changes every few frames, even on a paused game.
    await call(client, 'cocos_show_stats', { pageUrl, visible: false });
    await call(client, 'cocos_pause', { pageUrl });
    const path = '/InspectorTest/Canvas/Panel';
    const uuid = (await call(client, 'cocos_find_node', { pageUrl, path })).matches[0].uuid as string;
    const saved = await call(client, 'cocos_save_baseline', { pageUrl, name: 'start' });
    assert.equal(saved.saved, true, JSON.stringify(saved));
    assert.equal(saved.file, `start.web-${process.platform}.png`);
    const same = await call(client, 'cocos_compare_screenshot', { pageUrl, name: 'start' });
    assert.deepEqual([same.passed, same.diffPixels], [true, 0], JSON.stringify(same));

    const before = (await call(client, 'cocos_get_node_bounds', { pageUrl, uuid })).clippedViewport;
    const { before: transform } = await call(client, 'cocos_set_transform', { pageUrl, uuid, position: { x: 0, y: 0, z: 0 } });
    await call(client, 'cocos_set_transform', { pageUrl, uuid, position: { ...transform.position, x: transform.position.x + 40 } });
    const failed = await client.callTool({ name: 'cocos_compare_screenshot', arguments: { pageUrl, name: 'start', timeoutMs: 500 } }) as any;
    const moved = JSON.parse(failed.content[0].text);
    assert.equal(moved.passed, false, failed.content[0].text);
    assert.ok(moved.diffPixels > 0 && moved.diffBounds.width > 0, failed.content[0].text);
    assert.deepEqual(failed.content.map((block: any) => block.type), ['text', 'image', 'image']);
    // Where the panel was, and where it is now.
    const masked = await call(client, 'cocos_compare_screenshot', { pageUrl, name: 'start', masks: [before, { uuid }] });
    assert.deepEqual([masked.passed, masked.maskedPixels > 0], [true, true], JSON.stringify(masked));
    const flow = await client.callTool({ name: 'cocos_run_steps', arguments: { pageUrl, evidence: true, steps: [{ do: 'assert_screenshot', name: 'start', timeoutMs: 500 }] } }) as any;
    assert.equal(JSON.parse(flow.content[0].text).steps[0].value.image, 1, flow.content[0].text);
    assert.equal(flow.content.length, 3);
  } finally {
    await Promise.allSettled([client.close(), server.close(), browserConnection.close(), launched?.context.close() ?? Promise.resolve()]);
    await closeServer(fixtureServer).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});

for (const version of creatorVersions) test(`live Chromium exercises Cocos ${version} inspection, selection, highlight, and reconnect`, { timeout: 90_000 }, async () => {
  const fixtureServer = createFixtureServer(resolve(`test/fixtures/cocos-${version}`));
  const fixturePort = await listen(fixtureServer);
  const pageUrl = `http://127.0.0.1:${fixturePort}/`;
  const cdpPort = await reservePort();
  const profileRoot = await mkdtemp(join(tmpdir(), 'cocos-web-inspector-live-'));
  let launched: { browser: Browser; context: BrowserContext } | undefined;
  const browserConnection = new BrowserConnection(`http://127.0.0.1:${cdpPort}`);
  const server = createServer(browserConnection, { allowRuntimeMutation: true, allowBrowserData: true, allowWebPages: true, allowMethodCall: true });
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    launched = await launchBrowser(cdpPort, join(profileRoot, 'first'));
    const page = launched.context.pages()[0] ?? await launched.context.newPage();
    await page.goto(pageUrl);
    await waitForFixture(page);
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const pages = await call(client, 'cocos_list_pages', {});
    assert.equal(pages.pages.length, 1);
    assert.deepEqual(pages.pages[0].cocos, { detected: true, version, sceneName: 'InspectorTest' });
    assert.equal(pages.pages[0].url, pageUrl);
    const browserPages = await call(client, 'browser_list_pages', {});
    assert.equal(browserPages.pages.length, 1);
    assert.equal(browserPages.pages[0].url, pageUrl);
    assert.equal(typeof browserPages.pages[0].title, 'string');
    const browserSnapshot = await call(client, 'browser_page_snapshot', { pageUrl, selector: 'body', maxChars: 10_000, maxElements: 50 });
    assert.equal(browserSnapshot.url, pageUrl);
    assert.equal(typeof browserSnapshot.text, 'string');
    assert.ok(Array.isArray(browserSnapshot.elements));
    assert.equal(browserSnapshot.text.includes('<style>'), false);
    assert.equal(browserSnapshot.text.includes('System.import'), false);

    const runtime = await call(client, 'cocos_runtime_info', { pageUrl });
    assert.deepEqual(runtime.scene.name, 'InspectorTest');
    assert.ok(runtime.nodeCount >= 6);
    const diagnostics = await call(client, 'cocos_runtime_diagnostics', { pageUrl });
    assert.ok(diagnostics.nodeCount >= 6);
    assert.ok(diagnostics.componentCount >= 1);
    assert.ok(diagnostics.maxHierarchyDepth >= 1);
    assert.ok(diagnostics.render.drawCalls > 0, JSON.stringify(diagnostics.render));
    assert.ok(diagnostics.render.triangles > 0);
    assert.ok(diagnostics.render.frameTimeMs > 0);
    // Root publishes fps once per elapsed second, so it stays 0 right after the scene loads.
    await page.waitForFunction(() => (globalThis as any).cc.director.root.fps > 0);
    assert.ok((await call(client, 'cocos_runtime_diagnostics', { pageUrl })).render.fps > 0);
    assert.equal(diagnostics.unavailableMetrics.drawCalls, undefined);

    const tree = await call(client, 'cocos_scene_tree', { pageUrl, maxDepth: 6, maxNodes: 50 });
    assert.equal(tree.version, version);
    assert.equal(tree.scene.name, 'InspectorTest');
    assert.ok(tree.nodeCount >= 6);
    assert.deepEqual(tree.scene.children[0].children.map((node: { name: string }) => node.name), ['Panel', 'UICamera']);

    const found = await call(client, 'cocos_find_node', { pageUrl, path: '/InspectorTest/Canvas/Panel' });
    assert.equal(found.matches.length, 1);
    const panelUuid = found.matches[0].uuid as string;
    assert.ok(panelUuid);
    assert.deepEqual(await call(client, 'cocos_set_node_active', { pageUrl, uuid: panelUuid, active: false }), {
      changed: true,
      target: { nodeUuid: panelUuid },
      before: { active: true },
      after: { active: false },
      runtimeOnly: true,
    });
    assert.equal((await call(client, 'cocos_find_node', { pageUrl, uuid: panelUuid })).matches[0].active, false);
    assert.equal((await call(client, 'cocos_wait_for_property', { pageUrl, uuid: panelUuid, key: 'active', equals: false, timeoutMs: 300 })).matched, true);
    const hidden = await call(client, 'cocos_get_node_bounds', { pageUrl, uuid: panelUuid });
    assert.equal(hidden.visible, false);
    assert.equal(hidden.reason, 'INACTIVE');
    assert.equal((await call(client, 'cocos_click_node', { pageUrl, uuid: panelUuid })).clicked, false);
    assert.deepEqual(await call(client, 'cocos_set_node_active', { pageUrl, uuid: panelUuid, active: true }), {
      changed: true,
      target: { nodeUuid: panelUuid },
      before: { active: false },
      after: { active: true },
      runtimeOnly: true,
    });

    const context = await call(client, 'cocos_get_node', { pageUrl, uuid: panelUuid });
    assert.equal(context.node.path, '/InspectorTest/Canvas/Panel');
    const snapshot = await call(client, 'cocos_snapshot_subtree', { pageUrl, uuid: panelUuid, maxDepth: 2, maxNodes: 20 });
    assert.equal(snapshot.rootUuid, panelUuid);
    assert.equal(snapshot.snapshot.uuid, panelUuid);
    const observeInitial = await call(client, 'cocos_observe_changes', { pageUrl, uuid: panelUuid, maxDepth: 2, maxNodes: 50 });
    assert.equal(observeInitial.mode, 'full');
    assert.equal((await call(client, 'cocos_observe_changes', { pageUrl, uuid: panelUuid, maxDepth: 2, maxNodes: 50 })).mode, 'unchanged');
    await page.evaluate(() => { const node = (globalThis as any).cc.director.getScene().getChildByPath('Canvas/Panel'); node.active = false; });
    const observeChanged = await call(client, 'cocos_observe_changes', { pageUrl, uuid: panelUuid, maxDepth: 2, maxNodes: 50 });
    assert.equal(observeChanged.mode, 'delta');
    assert.ok(observeChanged.delta.changed.some((change: any) => change.uuid === panelUuid && change.changes.active === false));
    await page.evaluate(() => { (globalThis as any).cc.director.getScene().getChildByPath('Canvas/Panel').active = true; });
    assert.equal((await call(client, 'cocos_observe_changes', { pageUrl, uuid: panelUuid, maxDepth: 2, maxNodes: 50, reset: true })).reason, 'RESET');
    const bounds = await call(client, 'cocos_get_node_bounds', { pageUrl, uuid: panelUuid });
    assert.equal(bounds.available, true);
    assert.ok(bounds.visible);
    assert.ok(bounds.viewport.width > 0 && bounds.viewport.height > 0);
    const titleBounds = await call(client, 'cocos_get_node_bounds', { pageUrl, path: '/InspectorTest/Canvas/Panel/TitleLabel' });
    assert.deepEqual(await call(client, 'cocos_get_node_bounds', { pageUrl, targets: [{ uuid: panelUuid }, { path: '/InspectorTest/Canvas/Missing' }, { path: '/InspectorTest/Canvas/Panel/TitleLabel' }] }), {
      results: [{ i: 0, ...bounds }, { i: 1, error: { code: 'NODE_NOT_FOUND', message: 'Node not found' } }, { i: 2, ...titleBounds }],
      failed: 1,
    });
    const capture = await captureCall(client, { pageUrl, uuid: panelUuid });
    assert.equal(capture.captured, true);
    assert.equal(capture.mimeType, 'image/png');
    assert.ok(capture.data.length > 0);
    const canvasUuid = (await call(client, 'cocos_find_node', { pageUrl, path: '/InspectorTest/Canvas' })).matches[0].uuid as string;
    await page.setViewportSize({ width: 1024, height: 1024 });
    const fullCapture = await captureCall(client, { pageUrl, uuid: canvasUuid });
    assert.equal(fullCapture.captured, true, JSON.stringify({ ...fullCapture, data: undefined }));
    const display = async (path: string, componentType: string) => {
      const uuid = (await call(client, 'cocos_find_node', { pageUrl, path })).matches[0].uuid as string;
      return { uuid, properties: (await call(client, 'cocos_get_properties', { pageUrl, uuid, componentType, maxDepth: 0 })).properties };
    };
    assert.equal((await display('/InspectorTest/Canvas/Panel/TitleLabel', 'Label')).properties.string, 'Inspector title');
    assert.equal((await display('/InspectorTest/Canvas/Panel/TestButton', 'Button')).properties.interactable, true);
    assert.equal((await display('/InspectorTest/Canvas/Panel/IconSprite', 'Sprite')).properties.spriteFrame.name, 'default_sprite_splash');
    assert.equal((await display('/InspectorTest/Canvas/Panel/TestRichText', 'RichText')).properties.string, '<b>Rich</b> fixture');
    const toggle = await display('/InspectorTest/Canvas/Panel/TestToggle', 'Toggle');
    assert.equal(toggle.properties.isChecked, true);
    assert.equal((await call(client, 'cocos_click_node', { pageUrl, uuid: toggle.uuid })).clicked, true);
    assert.equal((await call(client, 'cocos_wait_for_property', { pageUrl, uuid: toggle.uuid, componentType: 'Toggle', key: 'isChecked', equals: false, timeoutMs: 2_000 })).matched, true);
    // The vendored scene has no EditBox, ScrollView, or Mask; build them at runtime so every fixture version covers them without a rebuild.
    const [editUuid, passwordUuid, scrollUuid] = await page.evaluate(() => {
      const { cc } = globalThis as any;
      const canvas = cc.director.getScene().getChildByName('Canvas');
      const add = (name: string, x: number, y: number, width: number, height: number, attach = true) => {
        const node = new cc.Node(name);
        node.layer = canvas.layer;
        node.addComponent('cc.UITransform').setContentSize(width, height);
        node.setPosition(x, y, 0);
        if (attach) canvas.addChild(node);
        return node;
      };
      // EditBox picks input or textarea when it loads, so set the mode before the node enters the scene.
      const edit = add('TestEditBox', -230, -250, 240, 50, false).addComponent('cc.EditBox');
      edit.inputMode = 6; // InputMode.SINGLE_LINE; the default ANY is a textarea where Enter adds a newline.
      canvas.addChild(edit.node);
      edit.node.on('text-changed', () => { (globalThis as any).__textChanged = ((globalThis as any).__textChanged ?? 0) + 1; });
      edit.node.on('editing-return', () => { (globalThis as any).__submitted = true; });
      const password = add('TestPassword', -230, -190, 240, 50, false).addComponent('cc.EditBox');
      password.inputFlag = 0; // InputFlag.PASSWORD
      password.inputMode = 6;
      canvas.addChild(password.node);
      const view = add('TestScroll', 220, -150, 240, 300);
      view.addComponent('cc.Mask');
      const content = new cc.Node('Content');
      content.layer = canvas.layer;
      content.addComponent('cc.UITransform').setContentSize(240, 1_200);
      content.getComponent('cc.UITransform').setAnchorPoint(0.5, 1);
      content.setPosition(0, 150, 0);
      for (let index = 0; index < 4; index++) {
        const row = new cc.Node(`Row${index}`);
        row.layer = canvas.layer;
        row.addComponent('cc.UITransform').setContentSize(200, 40);
        row.setPosition(0, -40 - index * 60, 0);
        row.addComponent('cc.Label').string = `Row ${index}`;
        content.addChild(row);
      }
      view.addChild(content);
      const scroll = view.addComponent('cc.ScrollView');
      scroll.content = content;
      scroll.horizontal = false;
      scroll.inertia = false;
      scroll.elastic = false;
      return [edit.node.uuid, password.node.uuid, view.uuid];
    });
    await page.waitForFunction(() => (globalThis as any).cc.director.getTotalFrames() > 0);
    const typed = await call(client, 'cocos_type_text', { pageUrl, uuid: editUuid, text: 'hello', submit: true });
    assert.deepEqual(typed.after, { string: 'hello' }, JSON.stringify(typed));
    assert.equal(typed.submitted, true);
    assert.ok(await page.evaluate(() => (globalThis as any).__textChanged > 0), 'typing must fire text-changed');
    assert.equal(await page.evaluate(() => (globalThis as any).__submitted), true, 'submit must fire editing-return');
    assert.deepEqual((await call(client, 'cocos_type_text', { pageUrl, uuid: editUuid, text: 'bye' })).after, { string: 'bye' }, 'typing replaces existing text');
    // A transparent DOM blocker must not let typing overwrite the previously focused EditBox.
    const passwordBounds = (await call(client, 'cocos_get_node_bounds', { pageUrl, uuid: passwordUuid })).clippedViewport;
    await page.evaluate(bounds => {
      const blocker = document.createElement('div');
      blocker.id = 'edit-blocker';
      Object.assign(blocker.style, { position: 'fixed', left: `${bounds.x}px`, top: `${bounds.y}px`, width: `${bounds.width}px`, height: `${bounds.height}px`, zIndex: '99999' });
      document.body.appendChild(blocker);
    }, passwordBounds);
    const blockedType = await call(client, 'cocos_type_text', { pageUrl, uuid: passwordUuid, text: 'must-not-type' });
    assert.deepEqual(blockedType, { typed: false, reason: 'NOT_FOCUSED' });
    assert.equal((await call(client, 'cocos_get_properties', { pageUrl, uuid: editUuid, componentType: 'EditBox', maxDepth: 0 })).properties.string, 'bye');
    await page.evaluate(() => {
      document.getElementById('edit-blocker')?.remove();
    });
    const secret = await call(client, 'cocos_type_text', { pageUrl, uuid: passwordUuid, text: 'hunter2' });
    assert.deepEqual(secret.after, { redacted: true }, JSON.stringify(secret));
    assert.equal(JSON.stringify(await call(client, 'cocos_get_properties', { pageUrl, uuid: passwordUuid, componentType: 'EditBox', maxDepth: 0 })).includes('hunter2'), false);
    const concurrent = await Promise.all([
      call(client, 'cocos_type_text', { pageUrl, uuid: editUuid, text: 'first' }),
      call(client, 'cocos_type_text', { pageUrl, uuid: passwordUuid, text: 'second' }),
    ]);
    assert.ok(concurrent.every(result => result.typed === true), JSON.stringify(concurrent));
    assert.deepEqual(concurrent[0].after, { string: 'first' });
    assert.equal(await page.evaluate(() => (globalThis as any).cc.director.getScene().getChildByPath('Canvas/TestPassword').getComponent('cc.EditBox').string), 'second');
    assert.equal((await client.callTool({ name: 'cocos_type_text', arguments: { pageUrl, uuid: panelUuid, text: 'x' } })).isError, true, 'type_text needs an EditBox');
    await page.evaluate(() => {
      // Capture phase: the engine stops propagation on the canvas.
      (globalThis as any).__keys = [];
      document.addEventListener('keydown', event => (globalThis as any).__keys.push(event.key), true);
      const { cc } = globalThis as any;
      (globalThis as any).__engineKeys = [];
      cc.systemEvent.on(cc.SystemEventType.KEY_DOWN, (event: any) => (globalThis as any).__engineKeys.push(event.keyCode));
    });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    assert.equal((await call(client, 'cocos_press_key', { pageUrl, key: 'ArrowLeft' })).pressed, true);
    assert.deepEqual(await page.evaluate(() => (globalThis as any).__keys), ['ArrowLeft'], 'press_key must dispatch a real keydown');
    assert.deepEqual(await page.evaluate(() => (globalThis as any).__engineKeys), [37], 'engine systemEvent must receive KEY_DOWN for ArrowLeft');
    const scrollY = () => page.evaluate(uuid => {
      const { cc } = globalThis as any;
      let found: any;
      const visit = (node: any) => { if (node.uuid === uuid) found = node; node.children.forEach(visit); };
      visit(cc.director.getScene());
      return found.getComponent('cc.ScrollView').getScrollOffset().y;
    }, scrollUuid);
    const offsetBefore = await scrollY();
    const dragged = await call(client, 'cocos_drag_node', { pageUrl, uuid: scrollUuid, dx: 0, dy: -150 });
    assert.equal(dragged.dragged, true);
    assert.ok(await scrollY() > offsetBefore + 20, `drag must scroll: ${offsetBefore} -> ${await scrollY()}`);

    const batches = await call(client, 'cocos_analyze_batches', { pageUrl });
    assert.ok(batches.batchCount > 1, JSON.stringify(batches));
    assert.equal(batches.batches.length, batches.batchCount);
    assert.ok(batches.reasons.MASK >= 1, `Mask must break a batch: ${JSON.stringify(batches.reasons)}`);
    assert.ok(batches.reasons.TEXTURE >= 1, `Label after Sprite must break on texture: ${JSON.stringify(batches.reasons)}`);
    assert.ok(batches.batches.some((batch: { node: { path: string } }) => batch.node.path.startsWith('/InspectorTest/Canvas/TestScroll')));
    assert.equal(await page.evaluate(() => Object.keys((globalThis as any).cc.director.root.batcher2D).includes('commitComp')), false, 'batch hooks must be removed after the frame');
    assert.equal((await call(client, 'cocos_analyze_batches', { pageUrl, limit: 1 })).batches.length, 1);
    const tinted = await call(client, 'cocos_analyze_batches', { pageUrl, tintMs: 300 });
    assert.ok(tinted.tinted >= tinted.batchCount - 1, JSON.stringify({ tinted: tinted.tinted, batchCount: tinted.batchCount }));
    assert.match(tinted.batches[0].color, /^hsl\(/);
    assert.equal(await page.evaluate(() => {
      const overlay = (globalThis as any).__cocosWebInspectorBatchOverlay as HTMLElement;
      return overlay?.isConnected && getComputedStyle(overlay).pointerEvents === 'none' && overlay.children.length;
    }), tinted.tinted, 'tint overlay must be pointer-transparent and hold one box per tinted node');
    await page.waitForFunction(() => !(globalThis as any).__cocosWebInspectorBatchOverlay, undefined, { timeout: 2_000 });

    const atlas = await call(client, 'cocos_dynamic_atlas', { pageUrl });
    assert.equal(atlas.available, true);
    assert.equal(atlas.config.enabled, true, JSON.stringify(atlas.config));
    assert.ok(atlas.atlasCount >= 1 && atlas.atlases[0].bytes > 0, JSON.stringify(atlas));
    assert.ok(atlas.atlases[0].textures.some((texture: { usedBy?: string }) => texture.usedBy?.startsWith('/InspectorTest/Canvas/Panel/')), 'packed textures name a node that draws them');
    assert.ok(atlas.packedInScene >= 1);
    const assetsBefore = await call(client, 'cocos_asset_report', { pageUrl, limit: 500 });
    assert.equal(assetsBefore.assets.filter((asset: { status: string }) => asset.status === 'unused').length, 0, 'a clean scene has no unused assets');
    const splash = assetsBefore.assets.find((asset: { name: string }) => asset.name === 'default_sprite_splash');
    assert.equal(splash.status, 'used');
    assert.ok(splash.refCount >= 1 && splash.usedBy.length >= 1);
    // A leak: assets loaded and shown, then the node is destroyed without decRef.
    await page.evaluate(() => {
      const { cc } = globalThis as any;
      const image = new cc.ImageAsset(document.createElement('canvas'));
      image._uuid = 'leak-image';
      const texture = new cc.Texture2D();
      texture._uuid = 'leak-texture';
      texture.image = image;
      const frame = new cc.SpriteFrame();
      frame._uuid = 'leak-frame';
      frame.texture = texture;
      for (const asset of [image, texture, frame]) {
        cc.assetManager.assets.add(asset._uuid, asset);
        asset.addRef();
      }
      const node = new cc.Node('LeakHolder');
      node.addComponent('cc.UITransform');
      node.addComponent('cc.Sprite').spriteFrame = frame;
      cc.director.getScene().getChildByName('Canvas').addChild(node);
    });
    assert.equal((await call(client, 'cocos_asset_report', { pageUrl, type: 'SpriteFrame' })).assets.find((asset: { uuid: string }) => asset.uuid === 'leak-frame').status, 'used');
    await page.evaluate(() => (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('LeakHolder').destroy());
    // destroy() only marks the node; the engine detaches it at the end of a later frame.
    await page.waitForFunction(() => !(globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('LeakHolder'), undefined, { timeout: 5_000 });
    const leaked = await call(client, 'cocos_asset_report', { pageUrl, unusedOnly: true });
    assert.deepEqual(leaked.assets.map((asset: { uuid: string }) => asset.uuid).sort(), ['leak-frame', 'leak-image', 'leak-texture']);
    assert.ok(leaked.assets.find((asset: { uuid: string }) => asset.uuid === 'leak-texture').bytes > 0);
    await page.evaluate(() => { for (const uuid of ['leak-frame', 'leak-texture', 'leak-image']) (globalThis as any).cc.assetManager.releaseAsset((globalThis as any).cc.assetManager.assets.get(uuid)); });
    assert.equal((await call(client, 'cocos_asset_report', { pageUrl, unusedOnly: true })).matched, 0);
    await page.evaluate(uuids => {
      const canvas = (globalThis as any).cc.director.getScene().getChildByName('Canvas');
      for (const child of [...canvas.children]) if (uuids.includes(child.uuid)) child.destroy();
    }, [editUuid, passwordUuid, scrollUuid]);
    assert.equal(context.parent.name, 'Canvas');
    const filtered = await call(client, 'cocos_find_node', { pageUrl, nameContains: 'Pan', componentType: 'InspectorFixture', active: true, pathPrefix: '/InspectorTest' });
    assert.equal(filtered.matches[0].uuid, panelUuid);
    const components = await call(client, 'cocos_get_components', { pageUrl, uuid: panelUuid });
    assert.deepEqual(components.components.map((component: { type: string }) => component.type), ['UITransform', 'InspectorFixture']);
    const fixtureComponentUuid = components.components.find((component: { type: string }) => component.type === 'InspectorFixture')?.uuid;
    assert.ok(fixtureComponentUuid);
    const transform = await call(client, 'cocos_set_transform', { pageUrl, uuid: panelUuid, position: { x: 10, y: 20, z: 0 } });
    assert.deepEqual(transform.after, { position: { x: 10, y: 20, z: 0 } });
    assert.deepEqual((await call(client, 'cocos_set_property', { pageUrl, uuid: panelUuid, componentUuid: fixtureComponentUuid, key: 'count', value: 7 })).after, { value: 7 });

    const properties = await call(client, 'cocos_get_properties', { pageUrl, uuid: panelUuid, componentUuid: fixtureComponentUuid, maxDepth: 3 });
    assert.equal(properties.properties.title, 'Inspector fixture');
    assert.equal(properties.properties.count, 7);
    assert.equal(properties.properties.featureEnabled, true);
    assert.equal(properties.properties.details.category, 'manual-test');
    assert.deepEqual(properties.properties.staleNode, { $type: 'Node', uuid: properties.properties.staleNode?.uuid, destroyed: true });
    const waited = await call(client, 'cocos_wait_for_property', { pageUrl, uuid: panelUuid, componentUuid: fixtureComponentUuid, key: 'count', equals: 7, timeoutMs: 1_000 });
    assert.deepEqual(waited, { matched: true, key: 'count', value: 7, polls: 1 });
    assert.equal((await call(client, 'cocos_wait_for_property', { pageUrl, uuid: panelUuid, componentUuid: fixtureComponentUuid, key: 'count', equals: 8, timeoutMs: 300 })).matched, false);
    assert.equal((await call(client, 'cocos_wait_for_property', { pageUrl, uuid: panelUuid, componentUuid: fixtureComponentUuid, key: 'count', notEquals: 8, timeoutMs: 300 })).matched, true);
    assert.equal((await call(client, 'cocos_wait_for_property', { pageUrl, uuid: panelUuid, componentUuid: fixtureComponentUuid, key: 'count', notEquals: 7, timeoutMs: 300, intervalMs: 50 })).matched, false);
    assert.equal((await call(client, 'cocos_wait_for_property', { pageUrl, uuid: panelUuid, componentUuid: fixtureComponentUuid, key: 'count', matches: '^[0-9]$', timeoutMs: 300 })).matched, true);
    assert.equal((await call(client, 'cocos_wait_for_property', { pageUrl, uuid: panelUuid, componentUuid: fixtureComponentUuid, key: 'count', matches: '^8', timeoutMs: 300, intervalMs: 50 })).matched, false);
    assert.equal((await client.callTool({ name: 'cocos_step_frame', arguments: { pageUrl } })).isError, true);
    // A new scheduler timer spends its first update initializing, so register it while the game still runs.
    await page.evaluate(() => {
      const root = globalThis as any;
      root.cc.director.getScheduler().schedule(() => { root.__ticks = (root.__ticks ?? 0) + 1; }, root.cc.director.getScene(), 0, false);
    });
    await page.waitForFunction(() => (globalThis as any).__ticks > 0);
    assert.equal((await call(client, 'cocos_pause', { pageUrl })).after.paused, true);
    await page.evaluate(() => { (globalThis as any).__ticks = 0; });
    const stepped = await call(client, 'cocos_step_frame', { pageUrl, frames: 3 });
    assert.equal(stepped.after.totalFrames - stepped.before.totalFrames, 3);
    assert.equal(await page.evaluate(() => (globalThis as any).__ticks), 3);
    assert.equal((await call(client, 'cocos_runtime_info', { pageUrl })).director.paused, true);
    assert.equal((await call(client, 'cocos_resume', { pageUrl })).after.paused, false);
    assert.equal(JSON.stringify(properties).includes('must-not-be-returned'), false);
    assert.equal(JSON.stringify(properties).includes('Property getter was invoked'), false);

    assert.equal((await call(client, 'cocos_get_selection', { pageUrl })).selection, null);
    const checkmark = await display('/InspectorTest/Canvas/Panel/TestToggle/Checkmark', 'Sprite');
    const mark = (await call(client, 'cocos_get_node_bounds', { pageUrl, uuid: checkmark.uuid })).viewport;
    const isChecked = () => call(client, 'cocos_get_properties', { pageUrl, uuid: toggle.uuid, componentType: 'Toggle', maxDepth: 0 }).then(result => result.properties.isChecked);
    const checkedBefore = await isChecked();
    await page.keyboard.down('Alt');
    await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 2);
    await page.keyboard.up('Alt');
    const picked = (await call(client, 'cocos_get_selection', { pageUrl })).selection;
    // The earlier click unchecked the toggle, which deactivates Checkmark, so the pick skips it and lands on TestToggle.
    assert.equal(picked.node.uuid, toggle.uuid);
    // Panel only lays out children, so it never counts as a pick target.
    assert.deepEqual(picked.stack.map((item: { name: string }) => item.name), ['TestToggle']);
    assert.equal(await isChecked(), checkedBefore, 'Alt+click must not reach the game');
    // Real games keep invisible full-screen blockers on top (opacity 0, or a container with no renderer); picks must look through them.
    await page.evaluate(() => {
      const { cc } = globalThis as any;
      const canvas = cc.director.getScene().getChildByName('Canvas');
      const holder = new cc.Node('Holder');
      holder.layer = canvas.layer;
      holder.addComponent('cc.UITransform').setContentSize(4_000, 4_000);
      const blocker = new cc.Node('Blocker');
      blocker.layer = canvas.layer;
      blocker.addComponent('cc.UITransform').setContentSize(4_000, 4_000);
      blocker.addComponent('cc.Sprite');
      blocker.addComponent('cc.UIOpacity').opacity = 0;
      holder.addChild(blocker);
      canvas.addChild(holder);
    });
    await page.keyboard.down('Alt');
    await page.mouse.click(mark.x + mark.width / 2, mark.y + mark.height / 2);
    await page.keyboard.up('Alt');
    assert.equal((await call(client, 'cocos_get_selection', { pageUrl })).selection.node.uuid, toggle.uuid);
    await page.evaluate(() => (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Holder').destroy());
    assert.deepEqual(await call(client, 'cocos_get_selection', { pageUrl, disable: true }), { version, picker: false, selection: null });

    assert.equal((await call(client, 'cocos_show_stats', { pageUrl, visible: false })).after.visible, false);
    assert.deepEqual((await call(client, 'cocos_show_stats', { pageUrl, visible: true })).after, { visible: true });
    assert.equal(await page.evaluate(() => (globalThis as any).cc.profiler.isShowingStats()), true);
    const emulated = await call(client, 'cocos_emulate_device', { pageUrl, preset: 'iphone-14', orientation: 'landscape', cpuSlowdown: 2, network: 'offline' });
    assert.deepEqual(emulated.after.device, { preset: 'iphone-14', width: 844, height: 390, deviceScaleFactor: 3, mobile: true, orientation: 'landscape' });
    assert.deepEqual(await page.evaluate(() => [innerWidth, innerHeight, devicePixelRatio, navigator.maxTouchPoints, navigator.onLine, /iPhone/.test(navigator.userAgent)]), [844, 390, 3, 5, false, true]);
    // Chrome never acknowledges Playwright mouse input under touch emulation; click and drag must send touch instead of hanging.
    // cocos_emulate_device waits for the canvas resize, so a click right after it lands on the new layout.
    assert.equal((await call(client, 'cocos_click_node', { pageUrl, uuid: toggle.uuid })).clicked, true);
    assert.equal((await call(client, 'cocos_drag_node', { pageUrl, uuid: panelUuid, dx: 30, dy: 0, steps: 3, durationMs: 0 })).dragged, true);
    assert.deepEqual((await call(client, 'cocos_emulate_device', { pageUrl, network: 'online', latencyMs: 300, downloadKbps: 500 })).after.latencyMs, 300);
    assert.deepEqual((await call(client, 'cocos_emulate_device', { pageUrl, reset: true })).after, {});
    // Reset clears every metrics override on the page, including Playwright's own viewport, back to the window size; Chrome applies it asynchronously.
    await page.waitForFunction(() => innerWidth !== 844, undefined, { timeout: 5_000 });
    assert.deepEqual(await page.evaluate(() => [devicePixelRatio, navigator.maxTouchPoints, navigator.onLine, /iPhone/.test(navigator.userAgent)]), [1, 0, true, false]);

    for (const viewport of [{ width: 1280, height: 720 }, { width: 640, height: 360 }]) {
      await page.setViewportSize(viewport);
      const highlighted = await call(client, 'cocos_highlight_node', { pageUrl, uuid: panelUuid, durationMs: 1_000 });
      assert.equal(highlighted.highlighted, true);
      for (const key of ['x', 'y', 'width', 'height']) assert.ok(Number.isFinite(highlighted.bounds[key]), `${key} must be finite`);
      assert.ok(highlighted.bounds.width > 0 && highlighted.bounds.height > 0);
      assert.equal(await page.locator('body > div').last().evaluate(element => getComputedStyle(element).pointerEvents), 'none');
    }

    // Paths stand in for UUIDs on every node tool, so agents skip a find_node round trip; a path matching several nodes is refused.
    const titlePath = '/InspectorTest/Canvas/Panel/TitleLabel';
    assert.equal((await call(client, 'cocos_get_node', { pageUrl, path: titlePath })).node.name, 'TitleLabel');
    assert.equal((await call(client, 'cocos_get_properties', { pageUrl, path: titlePath, componentType: 'Label', maxDepth: 0 })).properties.string, 'Inspector title');
    assert.equal((await call(client, 'cocos_get_node_bounds', { pageUrl, path: titlePath })).available, true);
    assert.equal((await call(client, 'cocos_wait_for_property', { pageUrl, path: titlePath, key: 'active', equals: true, timeoutMs: 300 })).matched, true);
    assert.equal((await call(client, 'cocos_set_node_active', { pageUrl, path: titlePath, active: false })).after.active, false);
    assert.equal((await call(client, 'cocos_set_node_active', { pageUrl, path: titlePath, active: true })).after.active, true);
    assert.equal((await call(client, 'cocos_click_node', { pageUrl, path: '/InspectorTest/Canvas/Panel/TestToggle' })).clicked, true);
    assert.deepEqual((await client.callTool({ name: 'cocos_get_node', arguments: { pageUrl, path: '/InspectorTest/Canvas/Missing' } })).structuredContent, { code: 'NODE_NOT_FOUND', message: 'Node not found' });
    const both = await client.callTool({ name: 'cocos_get_node', arguments: { pageUrl, uuid: panelUuid, path: titlePath } }) as any;
    assert.equal(both.isError, undefined, 'uuid wins when both are given');
    assert.equal(both.structuredContent.node.uuid, panelUuid);
    assert.equal((await client.callTool({ name: 'cocos_get_node', arguments: { pageUrl } })).isError, true, 'one of uuid or path is required');
    const twins = await page.evaluate(() => {
      const { cc } = globalThis as any;
      const panel = cc.director.getScene().getChildByName('Canvas').getChildByName('Panel');
      return [0, 1].map(() => { const twin = new cc.Node('Twin'); panel.addChild(twin); return twin.uuid; });
    });
    const ambiguousPath = await client.callTool({ name: 'cocos_set_node_active', arguments: { pageUrl, path: '/InspectorTest/Canvas/Panel/Twin', active: false } });
    assert.deepEqual(ambiguousPath.structuredContent, { code: 'AMBIGUOUS_NODE', message: `Path matches 2 nodes; pass one uuid: ${twins.join(', ')}` });
    assert.equal(await page.evaluate(() => (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').children.filter((child: any) => child.name === 'Twin').every((child: any) => child.active)), true, 'an ambiguous path mutates nothing');
    await page.evaluate(() => { for (const twin of (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').children.filter((child: any) => child.name === 'Twin')) twin.destroy(); });

    // Why a tap does or does not land: replays the engine dispatch order, dispatches nothing.
    const togglePath = '/InspectorTest/Canvas/Panel/TestToggle';
    const toggleState = () => call(client, 'cocos_get_properties', { pageUrl, path: togglePath, componentType: 'Toggle', maxDepth: 0 }).then(result => result.properties.isChecked);
    const checkedBeforeExplain = await toggleState();
    const interactables = () => call(client, 'cocos_list_interactables', { pageUrl, pathPrefix: '/InspectorTest/Canvas/Panel' });
    const listed = await interactables();
    const entry = (name: string) => listed.nodes.find((node: { path: string }) => node.path === `/InspectorTest/Canvas/Panel/${name}`);
    assert.equal(entry('TestToggle')?.type, 'Toggle', JSON.stringify(listed));
    assert.equal(entry('TestButton')?.type, 'Button', JSON.stringify(listed));
    const open = await call(client, 'cocos_explain_click', { pageUrl, path: togglePath });
    assert.deepEqual(entry('TestToggle').point, open.point, 'the listed point is the one explain_click resolves');
    assert.equal(await toggleState(), checkedBeforeExplain, 'list_interactables must not tap');
    assert.equal(open.clickable, true, JSON.stringify(open));
    assert.equal(open.claimedBy.path, '/InspectorTest/Canvas/Panel/TestToggle');
    assert.equal(await toggleState(), checkedBeforeExplain, 'explain_click must not tap');
    await page.evaluate(() => {
      const { cc } = globalThis as any;
      const panel = cc.director.getScene().getChildByName('Canvas').getChildByName('Panel');
      const shield = new cc.Node('Shield');
      shield.layer = panel.layer;
      shield.addComponent('cc.UITransform').setContentSize(2_000, 2_000);
      shield.addComponent('cc.BlockInputEvents');
      panel.addChild(shield);
    });
    const blocked = await call(client, 'cocos_explain_click', { pageUrl, path: togglePath });
    assert.equal(blocked.clickable, false, JSON.stringify(blocked));
    assert.deepEqual(blocked.reasons, ['BLOCKED_BY_BLOCK_INPUT_EVENTS'], JSON.stringify(blocked));
    assert.equal(blocked.claimedBy.path, '/InspectorTest/Canvas/Panel/Shield');
    const shielded = await interactables();
    assert.deepEqual(shielded.nodes, [], JSON.stringify(shielded));
    assert.equal(shielded.blocked.BLOCKED_BY_BLOCK_INPUT_EVENTS, listed.total, JSON.stringify(shielded));
    await page.evaluate(() => (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').getChildByName('Shield').destroy());
    const buttonPath = '/InspectorTest/Canvas/Panel/TestButton';
    const buttonComponent = (await call(client, 'cocos_get_components', { pageUrl, path: buttonPath })).components.find((item: { type: string }) => item.type === 'Button').uuid as string;
    await call(client, 'cocos_set_property', { pageUrl, path: buttonPath, componentUuid: buttonComponent, key: 'interactable', value: false }).catch(() => undefined);
    await page.evaluate(() => { (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').getChildByName('TestButton').getComponent('cc.Button').interactable = false; });
    assert.ok((await call(client, 'cocos_explain_click', { pageUrl, path: buttonPath })).reasons.includes('BUTTON_NOT_INTERACTABLE'));
    const greyed = await interactables();
    assert.deepEqual([greyed.total, greyed.blocked.BUTTON_NOT_INTERACTABLE], [listed.total - 1, 1], JSON.stringify(greyed));
    await page.evaluate(() => { (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').getChildByName('TestButton').getComponent('cc.Button').interactable = true; });
    const atPoint = await call(client, 'cocos_explain_click', { pageUrl, x: open.point.x, y: open.point.y });
    assert.equal(atPoint.claimedBy.path, open.claimedBy.path, 'a viewport point resolves the same claimer');

    // Callbacks that outlive their popup. The engine purges ones bound to a destroyed Cocos object; an arrow function registered on each
    // open is unowned, never purged, and grows; a component timer scheduled on a detached (pooled) node is reported as detached.
    const listenersBefore = await call(client, 'cocos_listener_report', { pageUrl });
    assert.equal(listenersBefore.destroyedCount, 0, JSON.stringify(listenersBefore.dead));
    const openLeakyPopup = () => page.evaluate(() => {
      const { cc } = globalThis as any;
      const node = new cc.Node('LeakyPopup');
      cc.director.getScene().getChildByName('Canvas').addChild(node);
      // A typical leak: an arrow callback the popup never removes.
      cc.director.on(cc.Director.EVENT_AFTER_DRAW, () => node.name);
      node.destroy();
    });
    await openLeakyPopup();
    const afterOne = await call(client, 'cocos_listener_report', { pageUrl });
    await openLeakyPopup();
    await openLeakyPopup();
    const afterThree = await call(client, 'cocos_listener_report', { pageUrl });
    const drawGroup = (report: Record<string, any>) => (report.unowned as Array<{ kind: string; event?: string; count: number }>).find(group => group.kind === 'director.on' && group.event === 'director_after_draw')?.count ?? 0;
    assert.equal(drawGroup(afterThree) - drawGroup(afterOne), 2, 'each open adds one unowned listener');
    await page.evaluate(() => {
      const { cc } = globalThis as any;
      const pooled = new cc.Node('PooledItem');
      class PoolTimer extends cc.Component { tick() { return 1; } }
      cc._decorator.ccclass('PoolTimer')(PoolTimer);
      const view = pooled.addComponent(PoolTimer);
      cc.director.getScheduler().schedule(view.tick, view, 5, false);
      (globalThis as any).__pooled = view;
    });
    const pooled = await call(client, 'cocos_listener_report', { pageUrl });
    assert.ok(pooled.dead.some((item: { kind: string; state: string; target: { node: string } }) => item.kind === 'schedule' && item.state === 'detached' && item.target.node === 'PooledItem'), JSON.stringify(pooled.dead));
    await page.evaluate(() => {
      const { cc } = globalThis as any;
      cc.director.getScheduler().unscheduleAllForTarget((globalThis as any).__pooled);
      const list = cc.director._callbackTable[cc.Director.EVENT_AFTER_DRAW];
      for (const info of [...list.callbackInfos]) if (info && info.target === undefined && /node\.name/.test(String(info.callback))) cc.director.off(cc.Director.EVENT_AFTER_DRAW, info.callback);
    });
    assert.equal(drawGroup(await call(client, 'cocos_listener_report', { pageUrl })), drawGroup(listenersBefore));

    // Visibility: each definite reason is provoked on a throwaway node, then the node is destroyed.
    const visibilityPath = '/InspectorTest/Canvas/Panel/TitleLabel';
    const shown = await call(client, 'cocos_explain_visibility', { pageUrl, path: visibilityPath });
    assert.equal(shown.visible, true, JSON.stringify(shown));
    const codes = (report: Record<string, any>) => (report.reasons as Array<{ code: string }>).map(reason => reason.code);
    await page.evaluate(() => { const node = (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').getChildByName('TitleLabel'); node.setScale(0, 1, 1); });
    assert.ok(codes(await call(client, 'cocos_explain_visibility', { pageUrl, path: visibilityPath })).includes('ZERO_SCALE'));
    await page.evaluate(() => { const node = (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').getChildByName('TitleLabel'); node.setScale(1, 1, 1); node.active = false; });
    assert.ok(codes(await call(client, 'cocos_explain_visibility', { pageUrl, path: visibilityPath })).includes('INACTIVE'));
    await page.evaluate(() => { const node = (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').getChildByName('TitleLabel'); node.active = true; node.layer = 1 << 3; });
    assert.ok(codes(await call(client, 'cocos_explain_visibility', { pageUrl, path: visibilityPath })).includes('LAYER_NOT_RENDERED'));
    await page.evaluate(() => { const node = (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').getChildByName('TitleLabel'); node.layer = (globalThis as any).cc.director.getScene().getChildByName('Canvas').layer; });
    assert.equal((await call(client, 'cocos_explain_visibility', { pageUrl, path: visibilityPath })).visible, true, 'restored node is visible again');

    // Layout: a Widget stretching both edges and a parent Layout are both named.
    const layoutBefore = await call(client, 'cocos_explain_layout', { pageUrl, path: visibilityPath });
    assert.equal(layoutBefore.target.name, 'TitleLabel');
    assert.ok(Array.isArray(layoutBefore.explanations));
    await page.evaluate(() => {
      const { cc } = globalThis as any;
      const host = new cc.Node('LayoutHost');
      host.layer = cc.director.getScene().getChildByName('Canvas').layer;
      host.addComponent('cc.UITransform').setContentSize(300, 100);
      const layout = host.addComponent('cc.Layout');
      layout.type = cc.Layout.Type.HORIZONTAL;
      layout.spacingX = 12;
      const child = new cc.Node('LayoutChild');
      child.layer = host.layer;
      child.addComponent('cc.UITransform').setContentSize(40, 40);
      const widget = child.addComponent('cc.Widget');
      widget.isAlignLeft = true;
      widget.isAlignRight = true;
      host.addChild(child);
      cc.director.getScene().getChildByName('Canvas').addChild(host);
    });
    const explained = await call(client, 'cocos_explain_layout', { pageUrl, path: '/InspectorTest/Canvas/LayoutHost/LayoutChild' });
    const layoutCodes = explained.explanations.map((item: { code: string }) => item.code);
    assert.ok(layoutCodes.includes('LAYOUT_CONTROLS_POSITION'), JSON.stringify(explained));
    assert.ok(layoutCodes.includes('WIDGET_STRETCHES_WIDTH'), JSON.stringify(explained));
    assert.equal(explained.parentLayout.type, 'HORIZONTAL');
    assert.equal(explained.parentLayout.spacingX, 12);
    assert.deepEqual(Object.keys(explained.widget.edges).sort(), ['left', 'right']);
    await page.evaluate(() => (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('LayoutHost').destroy());

    // Animation report: a tween target appears while its tween runs.
    const tweenTarget = await page.evaluate(() => {
      const { cc } = globalThis as any;
      const node = new cc.Node('TweenProbe');
      cc.director.getScene().getChildByName('Canvas').addChild(node);
      cc.tween(node).to(30, { scale: new cc.Vec3(2, 2, 2) }).start();
      return node.uuid as string;
    });
    const animations = await call(client, 'cocos_animation_report', { pageUrl });
    assert.ok(animations.tweens.some((tween: { target: { uuid?: string } }) => tween.target.uuid === tweenTarget), JSON.stringify(animations.tweens));
    assert.ok(animations.counts.tweenActions >= 1);
    await page.evaluate(() => (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('TweenProbe').destroy());

    // wait_stable: a real finite tween holds it; repeatForever does not, alone or after another step (a huge finite repeat).
    await page.evaluate(() => {
      const { cc } = globalThis as any;
      const canvas = cc.director.getScene().getChildByName('Canvas');
      const probe = (name: string) => { const node = new cc.Node(name); canvas.addChild(node); return node; };
      cc.tween(probe('SettleProbe')).to(1.5, { scale: new cc.Vec3(2, 2, 2) }).start();
      cc.tween(probe('SpinProbe')).by(0.2, { angle: 90 }).repeatForever().start();
      cc.tween(probe('LateSpinProbe')).delay(0.1).by(0.2, { angle: 90 }).repeatForever().start();
    });
    const settled = await call(client, 'cocos_run_steps', { pageUrl, steps: [
      { do: 'wait_stable', quietMs: 300, timeoutMs: 8_000 },
      { do: 'wait_for', mode: 'all', conditions: [{ on: 'node', path: '/InspectorTest/Canvas/SettleProbe', until: 'active' }, { on: 'node', path: '/InspectorTest/Canvas/Missing', until: 'gone' }] },
    ] });
    assert.equal(settled.completed, true, JSON.stringify(settled));
    // Tween action fields are verified on 3.8.8 only; older builds must say so instead of guessing.
    if (version === '3.8.8') {
      assert.ok(settled.steps[0].ms >= 700, `the finite tween did not hold wait_stable: ${settled.steps[0].ms} ms`);
      assert.equal(settled.steps[0].value.looping, 2, JSON.stringify(settled));
      assert.deepEqual(settled.steps[0].value.checked, ['scene', 'sceneLoading', 'animations', 'tweens', 'network'], JSON.stringify(settled));
    } else {
      assert.deepEqual(settled.steps[0].value.notChecked, ['tweens: unknown action shape'], JSON.stringify(settled));
    }
    assert.equal(settled.steps[1].value.matched.length, 2);
    await page.evaluate(() => {
      const canvas = (globalThis as any).cc.director.getScene().getChildByName('Canvas');
      for (const name of ['SettleProbe', 'SpinProbe', 'LateSpinProbe']) canvas.getChildByName(name).destroy();
    });

    // Frame profile samples real frames.
    const profile = await call(client, 'cocos_frame_profile', { pageUrl, frames: 20, timeoutMs: 8_000 });
    assert.ok(profile.sampled >= 5, JSON.stringify(profile));
    assert.ok(profile.frameMs.max >= profile.frameMs.p50 && profile.frameMs.p50 > 0, JSON.stringify(profile));

    // Event trace counts a known storm, then restores Node.prototype.emit exactly.
    const emitBefore = await page.evaluate(() => Object.prototype.hasOwnProperty.call((globalThis as any).cc.Node.prototype, 'emit'));
    await page.evaluate(() => {
      const { cc } = globalThis as any;
      const node = new cc.Node('Stormy');
      cc.director.getScene().getChildByName('Canvas').addChild(node);
      (globalThis as any).__storm = setInterval(() => node.emit('probe-storm'), 10);
    });
    const trace = await call(client, 'cocos_event_trace', { pageUrl, durationMs: 600 });
    const storm = trace.byEvent.find((item: { event: string }) => item.event === 'probe-storm');
    assert.ok(storm && storm.count >= 5, JSON.stringify(trace.byEvent));
    assert.equal(trace.top.find((item: { event: string }) => item.event === 'probe-storm').node, 'Stormy');
    await page.evaluate(() => {
      clearInterval((globalThis as any).__storm);
      (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Stormy').destroy();
    });
    assert.equal(await page.evaluate(() => Object.prototype.hasOwnProperty.call((globalThis as any).cc.Node.prototype, 'emit')), emitBefore, 'trace restores Node.prototype.emit');

    // Time scale multiplies every frame's dt.
    assert.deepEqual((await call(client, 'cocos_set_time_scale', { pageUrl })).after, { scale: 1 });
    const scaledTicks = async () => page.evaluate(() => new Promise<number>(resolve => {
      const { cc } = globalThis as any;
      let elapsed = 0;
      const tick = (dt: number) => { elapsed += dt; };
      cc.director.getScheduler().schedule(tick, cc.director.getScene(), 0, false);
      setTimeout(() => { cc.director.getScheduler().unschedule(tick, cc.director.getScene()); resolve(elapsed); }, 600);
    }));
    const normal = await scaledTicks();
    assert.deepEqual((await call(client, 'cocos_set_time_scale', { pageUrl, scale: 4 })).after, { scale: 4 });
    const fast = await scaledTicks();
    assert.ok(fast > normal * 2.5, `scale 4 must speed up game time: ${normal} -> ${fast}`);
    assert.deepEqual((await call(client, 'cocos_set_time_scale', { pageUrl, scale: 1 })), { changed: true, target: {}, before: { scale: 4 }, after: { scale: 1 }, runtimeOnly: true });
    assert.equal(await page.evaluate(() => Object.prototype.hasOwnProperty.call((globalThis as any).cc.director, 'tick')), false, 'scale 1 restores the original tick');

    // Method calls: engine methods on real components, game-style methods on a runtime component, and live-object arguments.
    const labelNode = (await call(client, 'cocos_find_node', { pageUrl, path: '/InspectorTest/Canvas/Panel/TitleLabel' })).matches[0].uuid as string;
    const labelComponent = (await call(client, 'cocos_get_components', { pageUrl, uuid: labelNode })).components.find((component: { type: string }) => component.type === 'Label').uuid as string;
    const labelTransform = (await call(client, 'cocos_get_components', { pageUrl, uuid: labelNode })).components.find((component: { type: string }) => component.type === 'UITransform').uuid as string;
    const converted = await call(client, 'cocos_call_method', { pageUrl, uuid: labelNode, componentUuid: labelTransform, method: 'convertToWorldSpaceAR', args: [{ x: 33_554_432, y: 0, z: 0 }] });
    assert.equal(converted.called, true);
    assert.ok(Number.isFinite(converted.result.value.x) && Math.abs(converted.result.value.x) > 1_000_000, JSON.stringify(converted));
    const named = await call(client, 'cocos_call_method', { pageUrl, uuid: labelNode, method: 'getChildByName', args: ['missing'] });
    assert.deepEqual(named.result, { value: null });
    const sibling = await call(client, 'cocos_call_method', { pageUrl, uuid: labelNode, method: 'getSiblingIndex' });
    assert.equal(typeof sibling.result.value, 'number');
    const component = await call(client, 'cocos_call_method', { pageUrl, uuid: labelNode, method: 'getComponent', args: ['cc.Label'] });
    assert.deepEqual(component.result.value, { $type: 'Component', uuid: labelComponent, type: 'Label' });
    await page.evaluate(() => {
      const { cc } = globalThis as any;
      class InspectorProbe extends cc.Component {
        score = 1;
        stats = { token: 'probe-token-secret', level: 2 };
        add(amount: number) { this.score += amount; return { score: this.score, stats: this.stats }; }
        target(node: any) { return node.name; }
        fail() { throw new TypeError('probe failure'); }
        later(value: string) { return new Promise(resolve => setTimeout(() => resolve(`done:${value}`), 50)); }
        never() { return new Promise(() => undefined); }
        _hidden() { return 'hidden'; }
      }
      cc._decorator.ccclass('InspectorProbe')(InspectorProbe);
      cc.director.getScene().getChildByName('Canvas').getChildByName('Panel').addComponent(InspectorProbe);
    });
    const probe = (await call(client, 'cocos_get_components', { pageUrl, uuid: panelUuid })).components.find((item: { type: string }) => item.type === 'InspectorProbe').uuid as string;
    const added = await call(client, 'cocos_call_method', { pageUrl, uuid: panelUuid, componentUuid: probe, method: 'add', args: [4] });
    assert.deepEqual(added.result.value, { score: 5, stats: { level: 2 } }, 'results use the property redaction rules');
    assert.equal(JSON.stringify(added).includes('probe-token-secret'), false);
    assert.ok(added.serialization.redacted >= 1);
    assert.equal((await call(client, 'cocos_call_method', { pageUrl, uuid: panelUuid, componentUuid: probe, method: 'target', args: [{ $node: labelNode }] })).result.value, 'TitleLabel');
    assert.equal((await call(client, 'cocos_call_method', { pageUrl, uuid: panelUuid, componentUuid: probe, method: 'target', args: [{ $path: '/InspectorTest/Canvas/Panel/TitleLabel' }] })).result.value, 'TitleLabel');
    assert.deepEqual((await call(client, 'cocos_call_method', { pageUrl, uuid: panelUuid, componentUuid: probe, method: 'fail' })).threw, { name: 'Error', message: '[redacted]' });
    assert.deepEqual((await call(client, 'cocos_call_method', { pageUrl, uuid: panelUuid, componentUuid: probe, method: 'later', args: ['x'], awaitMs: 2_000 })).result, { value: 'done:x' });
    const pending = await call(client, 'cocos_call_method', { pageUrl, uuid: panelUuid, componentUuid: probe, method: 'never', awaitMs: 100 });
    assert.equal(pending.timedOut, true);
    assert.equal((await client.callTool({ name: 'cocos_call_method', arguments: { pageUrl, uuid: panelUuid, componentUuid: probe, method: '_hidden' } })).isError, true, 'the schema rejects private names');
    for (const method of ['destroy', 'constructor', 'notThere']) {
      const refused = await client.callTool({ name: 'cocos_call_method', arguments: { pageUrl, uuid: panelUuid, componentUuid: probe, method } });
      assert.equal((refused.structuredContent as { code: string } | undefined)?.code, 'INVALID_MUTATION', `${method}: ${JSON.stringify(refused)}`);
    }
    assert.equal((await client.callTool({ name: 'cocos_call_method', arguments: { pageUrl, uuid: panelUuid, method: 'toString()' } })).isError, true, 'method names are identifiers');
    await page.evaluate(() => {
      const panel = (globalThis as any).cc.director.getScene().getChildByName('Canvas').getChildByName('Panel');
      panel.getComponent('InspectorProbe').destroy();
    });

    // Browser data: the game logs a secret, calls an API with a token, and stores one; every tool must mask them.
    await page.evaluate(async () => {
      console.log('login ok token=log-token-secret mode=guest');
      console.error('asset failed to load');
      localStorage.setItem('authToken', 'storage-token-secret');
      localStorage.setItem('settings', JSON.stringify({ volume: 3, password: 'storage-password-secret' }));
      await fetch('/api/login?access_token=query-token-secret&mode=guest', {
        method: 'POST',
        headers: { authorization: 'Bearer header-token-secret', 'content-type': 'application/json' },
        body: JSON.stringify({ user: 'bob', password: 'body-password-secret' }),
      });
      await fetch('/missing-asset.png').then(response => response.arrayBuffer()).catch(() => undefined);
    });
    const consoleResult = await call(client, 'cocos_console_messages', { pageUrl, textContains: 'login ok' });
    assert.equal(consoleResult.messages.length, 1);
    assert.equal(consoleResult.messages[0].text, 'login ok token=[redacted] mode=guest');
    assert.equal((await call(client, 'cocos_console_messages', { pageUrl, types: ['error'] })).messages.some((message: { text: string }) => message.text === 'asset failed to load'), true);
    const requests = await call(client, 'cocos_network_requests', { pageUrl, urlContains: '/api/login' });
    assert.equal(requests.requests.length, 1);
    assert.equal(requests.requests[0].status, 200);
    assert.ok(requests.requests[0].url.endsWith('/api/login?access_token=%5Bredacted%5D&mode=guest'), requests.requests[0].url);
    // Playwright attaches the response to its Request slightly after fetch resolves in the page.
    let failed: Array<{ url: string; status: number }> = [];
    for (let attempt = 0; attempt < 20 && !failed.some(request => request.url.endsWith('/missing-asset.png') && request.status === 404); attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 50));
      failed = (await call(client, 'cocos_network_requests', { pageUrl, failedOnly: true })).requests;
    }
    assert.ok(failed.some(request => request.url.endsWith('/missing-asset.png') && request.status === 404), JSON.stringify(failed));
    const detail = await call(client, 'cocos_network_request', { pageUrl, id: requests.requests[0].id, includeBody: true });
    assert.equal(detail.requestHeaders.authorization, '[redacted]');
    assert.equal(detail.responseHeaders['set-cookie'], '[redacted]');
    assert.deepEqual(JSON.parse(detail.requestBody.body), { user: 'bob', password: '[redacted]' });
    assert.deepEqual(JSON.parse(detail.responseBody.body), { user: 'bob', accessToken: '[redacted]', level: 7 });
    const local = await call(client, 'cocos_storage', { pageUrl, area: 'local' });
    assert.deepEqual(local.entries.find((entry: { key: string }) => entry.key === 'authToken').value, '[redacted]');
    assert.deepEqual(JSON.parse(local.entries.find((entry: { key: string }) => entry.key === 'settings').value), { volume: 3, password: '[redacted]' });
    const cookies = await call(client, 'cocos_storage', { pageUrl, area: 'cookies' });
    assert.equal(cookies.entries.find((entry: { name: string }) => entry.name === 'sid').value, '[redacted]');
    // Find and click by visible text: the fixture's TitleLabel shows 'Inspector title'.
    const byText = await call(client, 'cocos_find_node', { pageUrl, text: 'Inspector title' });
    assert.equal(byText.matches.length, 1, JSON.stringify(byText));
    assert.equal(byText.matches[0].text, 'Inspector title');
    assert.equal((await call(client, 'cocos_find_node', { pageUrl, textContains: 'nspector tit' })).matches.length, 1);
    assert.equal((await call(client, 'cocos_find_node', { pageUrl, text: 'Inspector' })).matches.length, 0);
    const textClick = await call(client, 'cocos_run_steps', { pageUrl, steps: [{ do: 'click', text: 'Inspector title' }, { do: 'click', text: 'No such text', ifPresent: true }] });
    assert.equal(textClick.completed, true, JSON.stringify(textClick));
    assert.equal(textClick.steps[1].skipped, true);
    // A failed flow with evidence: a screenshot that decodes, the scene, what can be tapped, and why the node failed.
    const failing = await client.callTool({ name: 'cocos_run_steps', arguments: { pageUrl, evidence: true, steps: [{ do: 'assert', uuid: byText.matches[0].uuid, componentType: 'Label', key: 'string', equals: 'not the title' }] } }) as any;
    const { completed, evidence } = JSON.parse(failing.content[0].text);
    assert.deepEqual([completed, failing.content.length, evidence.dropped, evidence.unavailable], [false, 2, [], []], failing.content[0].text);
    const size = await page.evaluate(async ({ data, mimeType }) => {
      const image = new Image();
      image.src = `data:${mimeType};base64,${data}`;
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    }, failing.content[1] as { data: string; mimeType: string });
    assert.ok(size[0]! > 0 && size[1]! > 0 && failing.content[1].data.length <= 50_000, String(size));
    assert.equal(evidence.scene.scene.name, 'InspectorTest');
    assert.ok(evidence.interactables.nodes.length > 0, JSON.stringify(evidence.interactables));
    assert.equal(evidence.explanation.target.uuid, byText.matches[0].uuid, JSON.stringify(evidence.explanation));
    // assert_no_errors only sees errors logged after the flow started; advance_time skips game time and restores the clock; frame_profile budgets pass or fail.
    await page.evaluate(() => { console.error('error before the flow'); setTimeout(() => console.error('error during the flow password=hunter2'), 800); });
    // Playwright delivers console events a moment after the page logs them; wait so the earlier error is in the baseline.
    await new Promise(resolve => setTimeout(resolve, 300));
    const errorFlow = await call(client, 'cocos_run_steps', { pageUrl, steps: [{ do: 'assert_no_errors' }, { do: 'sleep', ms: 1_400 }, { do: 'assert_no_errors' }] });
    assert.equal(errorFlow.completed, false, JSON.stringify(errorFlow));
    assert.equal(errorFlow.failedAt, 2, JSON.stringify(errorFlow));
    assert.match(errorFlow.steps[2].reason, /error during the flow password=\[redacted\]/);
    assert.doesNotMatch(errorFlow.steps[2].reason, /error before the flow|hunter2/);
    const timeSkip = await call(client, 'cocos_run_steps', { pageUrl, steps: [{ do: 'advance_time', gameMs: 2_000, scale: 10 }] });
    assert.equal(timeSkip.completed, true, JSON.stringify(timeSkip));
    assert.ok(timeSkip.steps[0].ms < 1_500, `advance_time took ${timeSkip.steps[0].ms} ms for 2000 game ms`);
    assert.equal((await call(client, 'cocos_set_time_scale', { pageUrl })).after.scale, 1, 'the clock is restored');
    const budgeted = await call(client, 'cocos_run_steps', { pageUrl, steps: [{ do: 'frame_profile', frames: 20, budget: { minFps: 1, maxFrameMs: 10_000 } }] });
    assert.equal(budgeted.completed, true, JSON.stringify(budgeted));
    const overBudget = await call(client, 'cocos_run_steps', { pageUrl, steps: [{ do: 'frame_profile', frames: 20, budget: { minFps: 240, maxP95Ms: 1 } }] });
    assert.equal(overBudget.completed, false);
    assert.match(overBudget.steps[0].reason, /Over budget: /);
    assert.equal((await call(client, 'cocos_frame_profile', { pageUrl, frames: 10, budget: { maxFrameMs: 10_000 } })).budget.passed, true);
    // wait_network: the earlier /api/login never counts; a fetch fired mid-flow does, with its status asserted.
    await page.evaluate(() => { setTimeout(() => { void fetch('/api/login?access_token=late-token-secret', { method: 'POST' }); void fetch('/missing-asset.png'); }, 300); });
    const netWait = await call(client, 'cocos_run_steps', { pageUrl, steps: [
      { do: 'wait_network', urlContains: '/api/login', method: 'POST', status: 200, timeoutMs: 5_000 },
      { do: 'wait_network', urlContains: '/missing-asset.png', status: 200, timeoutMs: 5_000 },
    ] });
    assert.equal(netWait.completed, false);
    assert.equal(netWait.steps[0].ok, true, JSON.stringify(netWait));
    assert.equal(netWait.steps[0].value.status, 200);
    assert.ok(netWait.steps[0].value.id > requests.requests[0].id, 'a new request, not the earlier one');
    assert.match(netWait.steps[1].reason, /returned 404, expected 200/);
    assert.equal(JSON.stringify(netWait).includes('late-token'), false);
    const everything = JSON.stringify([consoleResult, requests, detail, local, cookies, netWait]);
    for (const secret of ['log-token', 'query-token', 'header-token', 'body-password', 'response-token', 'storage-token', 'storage-password', 'server-session']) assert.equal(everything.includes(secret), false, secret);
    assert.deepEqual((await client.callTool({ name: 'cocos_network_request', arguments: { pageUrl, id: 999_999 } })).structuredContent, { code: 'REQUEST_NOT_FOUND', message: 'Request 999999 not found; list requests again, older entries are dropped' });
    await page.evaluate(() => localStorage.clear());

    // Cocos chooses its input backend at startup, so reload after enabling each touch override.
    for (const owner of ['tool', 'external'] as const) {
      const external = owner === 'external' ? await launched.context.newCDPSession(page) : undefined;
      try {
        if (external) await external.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
        else await call(client, 'cocos_emulate_device', { pageUrl, preset: 'iphone-14', orientation: 'landscape' });
        await page.reload();
        await waitForFixture(page);
        assert.ok(await page.evaluate(() => navigator.maxTouchPoints > 0), `${owner} touch emulation must be active at startup`);
        const touchScrollUuid = await page.evaluate(async () => {
          const { cc } = globalThis as any;
          const canvas = cc.director.getScene().getChildByName('Canvas');
          const view = new cc.Node('TouchScroll');
          view.layer = canvas.layer;
          view.addComponent('cc.UITransform').setContentSize(240, 300);
          view.addComponent('cc.Mask');
          const content = new cc.Node('Content');
          content.layer = canvas.layer;
          content.addComponent('cc.UITransform').setContentSize(240, 1_200);
          content.getComponent('cc.UITransform').setAnchorPoint(0.5, 1);
          content.setPosition(0, 150, 0);
          view.addChild(content);
          canvas.addChild(view);
          const scroll = view.addComponent('cc.ScrollView');
          scroll.content = content;
          scroll.horizontal = false;
          scroll.inertia = false;
          scroll.elastic = false;
          await new Promise<void>(resolve => cc.director.once(cc.Director.EVENT_AFTER_DRAW, resolve));
          return { view: view.uuid, content: content.uuid };
        });
        const touchScrollY = () => page.evaluate(() => (globalThis as any).cc.director.getScene().getChildByPath('Canvas/TouchScroll').getComponent('cc.ScrollView').getScrollOffset().y);
        const before = await touchScrollY();
        assert.equal((await call(client, 'cocos_drag_node', { pageUrl, uuid: touchScrollUuid.view, dx: 0, dy: -100 })).dragged, true);
        const after = await touchScrollY();
        assert.ok(after > before + 20, `${owner} touch drag must scroll: ${before} -> ${after}`);
        const maskedDrag = await call(client, 'cocos_drag_node', { pageUrl, uuid: touchScrollUuid.content, dx: 0, dy: -60 });
        assert.equal(maskedDrag.dragged, true);
        const viewBounds = (await call(client, 'cocos_get_node_bounds', { pageUrl, uuid: touchScrollUuid.view })).clippedViewport;
        assert.ok(maskedDrag.from.x >= viewBounds.x && maskedDrag.from.x <= viewBounds.x + viewBounds.width);
        assert.ok(maskedDrag.from.y >= viewBounds.y && maskedDrag.from.y <= viewBounds.y + viewBounds.height);
        assert.ok(await touchScrollY() > after + 20, `${owner} drag on masked content must reach the ScrollView`);
      } finally {
        if (external) {
          try {
            await external.send('Emulation.setTouchEmulationEnabled', { enabled: false });
          } finally {
            await external.detach();
          }
        } else {
          await call(client, 'cocos_emulate_device', { pageUrl, reset: true });
        }
      }
    }

    const secondPage = await launched.context.newPage();
    await secondPage.goto(`${pageUrl}?second=1`);
    await waitForFixture(secondPage);
    const listedPages = await call(client, 'cocos_list_pages', {});
    assert.equal(listedPages.pages.length, 2);
    assert.ok(listedPages.pages.every((item: { url: string }) => !item.url.includes('?')));
    const ambiguous = await client.callTool({ name: 'cocos_scene_tree', arguments: {} });
    assert.equal(ambiguous.isError, true);
    assert.deepEqual(ambiguous.structuredContent, {
      code: 'MULTIPLE_PAGES',
      message: `Multiple localhost pages found; pass pageUrl: ${pageUrl}, ${pageUrl}`,
    });
    const missingNode = await client.callTool({ name: 'cocos_get_node', arguments: { pageUrl, uuid: 'does-not-exist' } });
    assert.deepEqual(missingNode.structuredContent, { code: 'NODE_NOT_FOUND', message: 'Node not found' });
    const missing = await client.callTool({ name: 'cocos_runtime_info', arguments: { pageUrl: `http://127.0.0.1:${fixturePort}/missing` } });
    assert.equal(missing.isError, true);
    assert.equal((missing.structuredContent as any).code, 'PAGE_NOT_FOUND');
    assert.match((missing.structuredContent as any).message, new RegExp(`^Local page not found: http://127\\.0\\.0\\.1:${fixturePort}/missing \\(.*open pages, shown without them: http://127\\.0\\.0\\.1:${fixturePort}/`));
    assert.equal((await call(client, 'cocos_scene_tree', { pageUrl })).scene.name, 'InspectorTest');

    await launched.context.close();
    launched = await launchBrowser(cdpPort, join(profileRoot, 'second'));
    const reconnectedPage = launched.context.pages()[0] ?? await launched.context.newPage();
    await reconnectedPage.goto(pageUrl);
    await waitForFixture(reconnectedPage);
    assert.equal((await call(client, 'cocos_scene_tree', { pageUrl })).scene.name, 'InspectorTest');
  } finally {
    await Promise.allSettled([client.close(), server.close(), browserConnection.close(), launched?.context.close() ?? Promise.resolve()]);
    await closeServer(fixtureServer).catch(() => undefined);
    await rm(profileRoot, { recursive: true, force: true });
  }
});

test('live Chromium network tools never hang on unanswered requests or unfinished bodies', { timeout: 90_000 }, async t => {
  // /hold stays unanswered until released, /partial sends half a body and never ends, /reset drops the connection.
  const held = new Map<string, () => void>();
  const httpServer = createHttpServer((request, response) => {
    const path = request.url ?? '/';
    if (path.startsWith('/hold')) { held.set(path, () => response.end('released')); return; }
    if (path.startsWith('/partial')) { response.writeHead(200, { 'content-type': 'application/json' }); response.write('{"a":'); return; }
    if (path.startsWith('/reset')) { request.socket.destroy(); return; }
    if (path.startsWith('/redirect')) { response.writeHead(302, { location: '/nocontent' }).end(); return; }
    if (path.startsWith('/nocontent')) { response.writeHead(204).end(); return; }
    if (path.startsWith('/missing')) { response.writeHead(404).end(); return; }
    if (path.startsWith('/api/')) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"level":7}'); return; }
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<p>ok</p>');
  });
  // Just enough WebSocket: accept the handshake and answer every client message with a short text frame.
  const upgraded = new Set<import('node:stream').Duplex>();
  const reply = Buffer.from('42["auth",{"token":{"v":"received-secret"}}]');
  httpServer.on('upgrade', (request, socket) => {
    upgraded.add(socket);
    socket.on('error', () => undefined);
    socket.on('data', (data: Buffer) => {
      if ((data[0]! & 0x0f) === 8) socket.end();
      else socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
    });
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  const pageUrl = `http://127.0.0.1:${await listen(httpServer)}/`;
  const cdpPort = await reservePort();
  const profileRoot = await mkdtemp(join(tmpdir(), 'cocos-web-inspector-net-'));
  let launched: { browser: Browser; context: BrowserContext } | undefined;
  const browserConnection = new BrowserConnection(`http://127.0.0.1:${cdpPort}`);
  const server = createServer(browserConnection, { allowRuntimeMutation: true, allowBrowserData: true });
  const client = new Client({ name: 'integration-test-network', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const sleep = (ms: number) => new Promise(resolveWait => setTimeout(resolveWait, ms));
  // The client timeout turns a hung tool into a failure instead of a stalled run.
  const timed = async (name: string, args: Record<string, unknown>, limitMs: number): Promise<Record<string, any>> => {
    const started = Date.now();
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: limitMs });
    assert.ok(Date.now() - started < limitMs, `${name} took ${Date.now() - started} ms`);
    return structured(result);
  };
  const list = async (urlContains: string): Promise<Array<Record<string, any>>> => (await timed('cocos_network_requests', { urlContains }, 4_000)).requests;
  const waitStep = (urlContains: string, timeoutMs = 1_000) => ({ do: 'wait_network', urlContains, timeoutMs });
  const flow = (steps: unknown[], extra: Record<string, unknown> = {}, limitMs = 8_000) => timed('cocos_run_steps', { steps, ...extra }, limitMs);

  try {
    launched = await launchBrowser(cdpPort, profileRoot);
    const page = launched.context.pages()[0] ?? await launched.context.newPage();
    await page.goto(pageUrl);
    // Opens a socket, sends a secret, and resolves once the server's answer arrives.
    const openSocket = (name: string) => page.evaluate(name => new Promise<void>((done, fail) => {
      const socket = new WebSocket(`ws://${location.host}/ws?name=${name}&token=url-secret`);
      (globalThis as any).lastSocket = socket;
      socket.onopen = () => socket.send(JSON.stringify({ password: 'sent-secret' }));
      socket.onmessage = () => done();
      socket.onerror = () => fail(new Error('socket failed'));
    }), name);
    await openSocket('early');
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await list('nothing'); // attach the server so it records what follows
    const sockets = async (): Promise<Array<Record<string, any>>> => (await timed('cocos_network_requests', { resourceType: 'websocket' }, 4_000)).requests;
    await page.evaluate(() => new Promise<void>(done => {
      const socket = (globalThis as any).lastSocket as WebSocket;
      socket.onmessage = () => done();
      socket.send('after attach');
    }));
    assert.deepEqual(await sockets(), [], 'a socket opened before attach is not seen');

    await t.test('web socket frames are redacted; a reload ends sockets and a hash change does not', async () => {
      await page.goto(pageUrl);
      // The test drives Chromium over its own CDP client, so the server can lag the page by a few events.
      const until = async (done: (rows: Array<Record<string, any>>) => boolean) => {
        let rows = await sockets();
        for (let attempt = 0; attempt < 60 && !done(rows); attempt++) { await sleep(50); rows = await sockets(); }
        return rows;
      };
      await openSocket('first');
      const rows = await until(rows => rows[0]?.frames === 2);
      assert.equal(rows.length, 1, JSON.stringify(rows));
      const first = rows[0]!;
      assert.deepEqual([first.method, first.status, first.frames, first.durationMs], ['GET', 101, 2, undefined]);
      assert.ok(first.url.startsWith('ws://127.0.0.1:') && first.url.includes('name=first'), first.url);
      const detail = await timed('cocos_network_request', { id: first.id, includeBody: true }, 4_000);
      assert.deepEqual(detail.frames.map((frame: { direction: string; data: string }) => [frame.direction, frame.data]), [['sent', '{"password":"[redacted]"}'], ['received', '42["auth",{"token":"[redacted]"}]']]);
      assert.doesNotMatch(JSON.stringify([rows, detail]), /url-secret|sent-secret|received-secret/);

      await page.evaluate(() => { location.hash = 'lobby'; history.pushState(null, '', '/pushed'); });
      await sleep(300);
      assert.equal((await sockets())[0]!.durationMs, undefined, 'still open');
      assert.equal(await page.evaluate(() => (globalThis as any).lastSocket.readyState), 1);
      await page.reload();
      assert.equal(typeof (await until(rows => rows[0]?.durationMs !== undefined))[0]!.durationMs, 'number', 'ended by the reload');
      await openSocket('second');
      await page.evaluate(() => { location.hash = 'table'; });
      await sleep(300);
      const after = await until(rows => rows[1]?.frames === 2);
      assert.deepEqual(after.map(row => [/name=(\w+)/.exec(row.url)?.[1], row.durationMs === undefined, row.frames]), [['first', false, 2], ['second', true, 2]]);
      assert.equal(after[0]!.id, first.id);
      // wait_frame: only frames that arrive after the flow started count, here sent by the page mid-flow.
      await page.evaluate(() => { setTimeout(() => (globalThis as any).lastSocket.send('mid flow'), 500); });
      const waited = await flow([{ do: 'wait_frame', urlContains: 'name=second', direction: 'received', textContains: '"auth"', timeoutMs: 5_000 }]);
      assert.equal(waited.completed, true, JSON.stringify(waited));
      assert.equal(waited.steps[0].value.data, '42["auth",{"token":"[redacted]"}]');
      assert.ok(waited.steps[0].ms >= 300, 'the answer from before the flow is not reused');
      assert.doesNotMatch(JSON.stringify(waited), /url-secret|received-secret/);
    });
    const fire = async (path: string) => {
      await page.evaluate(url => { void fetch(url).then(response => response.text()).catch(() => undefined); }, path);
      await sleep(300);
    };
    const fireLater = (paths: string[], ms: number) => page.evaluate(({ paths, ms }) => { setTimeout(() => { for (const url of paths) void fetch(url).catch(() => undefined); }, ms); }, { paths, ms });
    const release = async (path: string) => {
      for (let attempt = 0; attempt < 100 && !held.has(path); attempt++) await sleep(50);
      assert.ok(held.has(path), `${path} never reached the server`);
      held.get(path)!();
    };

    await t.test('a response that arrived before the first listing has its status', async () => {
      await fire('/early');
      assert.deepEqual((await list('/early')).map(row => row.status), [200]);
    });

    await t.test('an unanswered request is pending, not a failure, and blocks nothing', async () => {
      await page.goto(pageUrl);
      await fire('/hold?never');
      const rows = await list('/hold?never');
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.status, null);
      assert.equal(rows[0]!.failure, undefined);
      assert.equal((await timed('cocos_network_requests', { urlContains: '/hold?never', failedOnly: true }, 4_000)).requests.length, 0);
      assert.equal((await flow([waitStep('/nomatch')], {}, 4_000)).completed, false);
      assert.equal((await flow([waitStep('/nomatch', 30_000)], { totalTimeoutMs: 1_000 }, 4_000)).completed, false);
      const longPoll = await flow([{ ...waitStep('/nomatch'), intervalMs: 2_000 }], {}, 4_000);
      assert.ok(longPoll.steps[0].ms < 1_800, `the poll sleep overran timeoutMs: ${longPoll.steps[0].ms} ms`);
      const detail = await timed('cocos_network_request', { id: rows[0]!.id, includeBody: true }, 4_000);
      assert.equal(detail.status, undefined);
      assert.equal(detail.responseBody, undefined);
      assert.ok(detail.requestHeaders);
      // Sent during the wait: it is newer than the flow baseline, matches the URL, and still must not count.
      await fireLater(['/hold?during'], 500);
      const during = await flow([waitStep('/hold?during', 2_000)], {}, 6_000);
      assert.equal(during.completed, false);
      assert.match(during.steps[0].reason, /No request containing "\/hold\?during" completed/);
    });

    await t.test('wait_stable is held by a request hung since before the flow, unless ignored', async () => {
      await page.goto(pageUrl);
      await fire('/hold?stable');
      // This page is not a game: a minimal runtime is enough for the network half of wait_stable.
      const installRuntime = () => page.evaluate(() => { (globalThis as any).cc = { ENGINE_VERSION: '3.8.8', director: { getScene: () => ({ uuid: 'scene' }), isPaused: () => false, _loadingScene: '' } }; });
      await installRuntime();
      // A history push keeps the document, so its requests still count.
      await page.evaluate(() => history.pushState(null, '', location.href));
      const stable = { do: 'wait_stable', quietMs: 200, timeoutMs: 1_000 };
      const blocked = await flow([stable], {}, 4_000);
      assert.equal(blocked.completed, false);
      assert.match(blocked.steps[0].reason, /pending request\(s\): .*\/hold\?/);
      const ignored = await flow([{ ...stable, ignoreUrl: '/hold' }], {}, 4_000);
      assert.equal(ignored.completed, true, JSON.stringify(ignored));
      // A redirected navigation that ends in 204 keeps the old document, and its requests, alive.
      const stayed = page.waitForResponse(response => response.status() === 204);
      await page.evaluate(() => { location.href = '/redirect'; });
      await stayed;
      const kept = await flow([stable], {}, 4_000);
      assert.match(kept.steps[0].reason ?? '', /pending request\(s\): .*\/hold\?stable/, JSON.stringify(kept));
      // Chrome reports nothing more for requests of a replaced document, so a reload must release them.
      await page.reload();
      await installRuntime();
      const reloaded = await flow([stable], {}, 4_000);
      assert.equal(reloaded.completed, true, JSON.stringify(reloaded));
    });

    await t.test('a request pending across a reload', async () => {
      await page.goto(pageUrl);
      await fire('/hold?reload');
      await page.reload();
      assert.equal((await list('/hold?reload')).length, 1);
      assert.equal((await flow([waitStep('/nomatch')], {}, 4_000)).completed, false);
    });

    await t.test('an unfinished body reads as BODY_PENDING', async () => {
      await page.goto(pageUrl);
      await fire('/partial');
      const rows = await list('/partial');
      assert.equal(rows[0]!.status, 200);
      const detail = await timed('cocos_network_request', { id: rows[0]!.id, includeBody: true }, 8_000);
      assert.deepEqual(detail.responseBody, { unavailable: 'BODY_PENDING' });
      assert.equal(detail.status, 200);
      assert.equal((await flow([waitStep('/nomatch')], {}, 4_000)).completed, false);
    });

    await t.test('requests completing out of order each match one wait_network', async () => {
      await page.goto(pageUrl);
      await fireLater(['/hold?order=a', '/hold?order=b'], 700);
      const running = flow([waitStep('order=b', 5_000), waitStep('order=a', 5_000), waitStep('order=', 1_000)], {}, 12_000);
      await release('/hold?order=b');
      await sleep(500);
      await release('/hold?order=a');
      const result = await running;
      assert.equal(result.steps[0].ok, true, JSON.stringify(result));
      assert.equal(result.steps[1].ok, true, JSON.stringify(result));
      assert.ok(result.steps[1].value.id < result.steps[0].value.id, 'ids follow request order');
      assert.equal(result.failedAt, 2, 'neither request is matched twice');
    });

    await t.test('a pending request shows its status once the response arrives', async () => {
      await page.goto(pageUrl);
      await fire('/hold?later');
      const before = await list('/hold?later');
      assert.equal(before[0]!.status, null);
      await release('/hold?later');
      await sleep(500);
      const after = await list('/hold?later');
      assert.deepEqual(after.map(row => [row.id, row.status]), [[before[0]!.id, 200]]);
    });

    await t.test('a dropped connection is still a failure', async () => {
      await page.goto(pageUrl);
      await fire('/reset');
      const rows = (await timed('cocos_network_requests', { urlContains: '/reset', failedOnly: true }, 4_000)).requests;
      assert.ok(rows.length >= 1 && rows[0].failure, JSON.stringify(rows));
    });

    // Far more than the ~100 requests Playwright itself keeps, sent with no tool call in between.
    const burst = (target: Page, first: string[], count: number) => target.evaluate(async ({ first, count }) => {
      const get = (url: string) => fetch(url).then(response => response.text()).catch(() => undefined);
      for (const url of first) await get(url);
      for (let index = 0; index < count; index++) await get(`/filler?${index}`);
    }, { first, count });

    await t.test('old requests survive hundreds of later ones', async () => {
      await page.goto(pageUrl);
      await burst(page, ['/api/history', '/missing?history', '/reset?history'], 220);
      const [api] = await list('/api/history');
      assert.equal(api?.status, 200);
      assert.equal((await list('/missing?history'))[0]?.status, 404);
      assert.match((await list('/reset?history'))[0]?.failure ?? '', /net::ERR_/);
      const detail = await timed('cocos_network_request', { id: api!.id, includeBody: true }, 4_000);
      assert.equal(detail.status, 200);
      assert.deepEqual(detail.responseBody, { body: '{"level":7}', truncated: false });
    });

    await t.test('wait_network finds a call followed by hundreds of requests', async () => {
      await page.goto(pageUrl);
      await page.evaluate(() => { setTimeout(() => { for (const url of ['/api/burst', ...Array.from({ length: 220 }, (_, index) => `/filler?${index}`)]) void fetch(url).catch(() => undefined); }, 500); });
      // The first poll runs before the burst and the next one after all of it.
      const result = await flow([{ ...waitStep('/api/burst', 5_000), intervalMs: 2_000 }]);
      assert.equal(result.completed, true, JSON.stringify(result));
    });

    await t.test('a page opened after attach and a popup are recorded from the start', async () => {
      // The test drives the browser over its own CDP client, which resumes a new page before the server has it; wait for the server.
      const attached = async (url: string) => {
        for (let attempt = 0; attempt < 100 && !(await browserConnection.pages()).some(open => open.url() === url); attempt++) await sleep(50);
      };
      await page.goto(pageUrl);
      const opened = await launched!.context.newPage();
      await opened.goto(`${pageUrl}opened`);
      await attached(`${pageUrl}opened`);
      await burst(opened, ['/api/opened'], 150);
      const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(() => { window.open('/popup'); })]);
      await popup.waitForURL(`${pageUrl}popup`);
      await attached(`${pageUrl}popup`);
      await burst(popup, ['/api/popup'], 150);
      for (const name of ['opened', 'popup']) {
        const rows = (await timed('cocos_network_requests', { pageUrl: `${pageUrl}${name}`, urlContains: `/api/${name}` }, 4_000)).requests;
        assert.deepEqual(rows.map((row: { status: number }) => row.status), [200], name);
      }
      await Promise.all([opened.close(), popup.close()]);
    });
  } finally {
    await Promise.allSettled([client.close(), server.close(), browserConnection.close(), launched?.context.close() ?? Promise.resolve()]);
    httpServer.closeAllConnections();
    upgraded.forEach(socket => socket.destroy());
    await closeServer(httpServer).catch(() => undefined);
    await rm(profileRoot, { recursive: true, force: true });
  }
});

// The 2.x engine is not redistributable (its shipped license forbids it), so it is supplied locally: COCOS_2X_ENGINE, or the copy inside an installed Creator 2.4.15.
const engine2x = process.env.COCOS_2X_ENGINE || 'C:/ProgramData/cocos/editors/Creator/2.4.15/resources/engine/bin/.cache/web-mobile/cocos2d-js-min.js';
const engine2xFound = await stat(engine2x).then(info => info.isFile(), () => false);
if (process.env.COCOS_2X_ENGINE && !engine2xFound) throw new Error(`COCOS_2X_ENGINE does not point to a file: ${engine2x}`);

test('live Chromium inspects the Cocos 2.4.15 fixture through the read-only 2.x tools', { timeout: 90_000, skip: engine2xFound ? false : `SKIPPED: no Cocos 2.4.15 engine; set COCOS_2X_ENGINE to cocos2d-js-min.js (default ${engine2x})` }, async () => {
  const fixtureServer = createFixtureServer(resolve('test/fixtures/cocos-2.4.15'), engine2x);
  const fixturePort = await listen(fixtureServer);
  const pageUrl = `http://127.0.0.1:${fixturePort}/`;
  const cdpPort = await reservePort();
  const profileRoot = await mkdtemp(join(tmpdir(), 'cocos-web-inspector-2x-'));
  let launched: { browser: Browser; context: BrowserContext } | undefined;
  const browserConnection = new BrowserConnection(`http://127.0.0.1:${cdpPort}`);
  const server = createServer(browserConnection, { allowRuntimeMutation: true, allowMethodCall: true });
  const client = new Client({ name: 'integration-test-2x', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    launched = await launchBrowser(cdpPort, profileRoot);
    const page = launched.context.pages()[0] ?? await launched.context.newPage();
    await page.goto(pageUrl);
    await waitForFixture(page);
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const pages = await call(client, 'cocos_list_pages', {});
    assert.deepEqual(pages.pages[0].cocos, { detected: true, version: '2.4.15', sceneName: 'InspectorTest' });
    assert.equal((await call(client, 'cocos_runtime_info', { pageUrl })).scene.name, 'InspectorTest');

    const tree = await call(client, 'cocos_scene_tree', { pageUrl, maxDepth: 6 });
    assert.deepEqual(tree.scene.children[0].children.map((node: { name: string }) => node.name), ['Main Camera', 'Panel']);
    const panel = (await call(client, 'cocos_find_node', { pageUrl, path: '/InspectorTest/Canvas/Panel' })).matches[0];
    assert.deepEqual(panel.componentTypes, ['InspectorFixture']);

    // 2.x keeps public values in `_x` backing fields behind accessors: expose them as `x`, redact secrets, never run getters.
    const properties = await call(client, 'cocos_get_properties', { pageUrl, uuid: panel.uuid, componentType: 'InspectorFixture' });
    assert.equal(properties.properties.publicValue, 42);
    assert.equal(properties.properties.level, 7);
    assert.equal(properties.properties.title, 'canary');
    assert.equal(properties.properties.accessToken, undefined);
    // The throwing getter never ran: the value comes from its backing field.
    assert.equal(properties.properties.mustNotRun, 'backing-value');
    assert.equal(properties.properties._level, undefined);
    assert.equal(properties.properties.tag, 'n-dollar');

    const bounds = await call(client, 'cocos_get_node_bounds', { pageUrl, uuid: panel.uuid });
    assert.equal(bounds.available, true, JSON.stringify(bounds));
    assert.ok(bounds.viewport.width > 0 && bounds.viewport.height > 0);
    assert.equal((await call(client, 'cocos_highlight_node', { pageUrl, uuid: panel.uuid })).highlighted, true);

    const active = await call(client, 'cocos_set_node_active', { pageUrl, uuid: panel.uuid, active: false });
    assert.equal(active.changed, true, JSON.stringify(active));
    assert.equal((await call(client, 'cocos_set_node_active', { pageUrl, uuid: panel.uuid, active: true })).after.active, true);

    const moved = await call(client, 'cocos_set_transform', { pageUrl, uuid: panel.uuid, position: { x: 11, y: 22, z: 0 }, scale: { x: 2, y: 2, z: 1 }, rotation: { x: 0, y: 0, z: 0, w: 1 } });
    assert.equal(moved.changed, true, JSON.stringify(moved));
    assert.deepEqual(moved.after.position, { x: 11, y: 22, z: 0 });
    assert.deepEqual(moved.after.scale, { x: 2, y: 2, z: 1 });

    const paused = await call(client, 'cocos_pause', { pageUrl });
    assert.equal(paused.after.paused, true, JSON.stringify(paused));
    const stepped = await call(client, 'cocos_step_frame', { pageUrl, frames: 2 });
    assert.ok(stepped.after.totalFrames > stepped.before.totalFrames, JSON.stringify(stepped));
    assert.equal((await call(client, 'cocos_resume', { pageUrl })).after.paused, false);
    assert.equal((await call(client, 'cocos_show_stats', { pageUrl, visible: true })).after.visible, true);
    assert.equal((await call(client, 'cocos_show_stats', { pageUrl, visible: false })).after.visible, false);

    const fixtureComponent = (await call(client, 'cocos_get_components', { pageUrl, uuid: panel.uuid })).components.find((component: any) => component.type === 'InspectorFixture');
    const written = await call(client, 'cocos_set_property', { pageUrl, uuid: panel.uuid, componentUuid: fixtureComponent.uuid, key: 'publicValue', value: 99 });
    assert.deepEqual([written.before.value, written.after.value], [42, 99], JSON.stringify(written));
    const accessorWrite = await client.callTool({ name: 'cocos_set_property', arguments: { pageUrl, uuid: panel.uuid, componentUuid: fixtureComponent.uuid, key: 'level', value: 1 } });
    assert.equal(accessorWrite.isError, true);
    const called = await call(client, 'cocos_call_method', { pageUrl, uuid: panel.uuid, componentUuid: fixtureComponent.uuid, method: 'add', args: [2, 3] });
    assert.equal(called.result.value, 5, JSON.stringify(called));

    const semantic = (await call(client, 'cocos_observe_changes', { pageUrl, reset: true })).snapshot;
    const semanticPanel = semantic.nodes.find((node: any) => node.name === 'Panel');
    assert.deepEqual(semanticPanel.uiBounds, { x: -200, y: -150, width: 400, height: 300 }, JSON.stringify(semanticPanel));
    assert.deepEqual(semanticPanel.scale, { x: 2, y: 2, z: 1 });
    assert.equal(semantic.nodes.find((node: any) => node.name === 'Title').labelText, 'Inspector 2.x');
    assert.equal(semantic.nodes.find((node: any) => node.name === 'PlayButton').buttonInteractable, true);
    assert.equal((await call(client, 'cocos_get_selection', { pageUrl })).picker, true);
    assert.equal((await call(client, 'cocos_get_selection', { pageUrl, disable: true })).picker, false);

    const playButton = (await call(client, 'cocos_find_node', { pageUrl, path: '/InspectorTest/Canvas/Panel/PlayButton' })).matches[0];
    const click = await call(client, 'cocos_explain_click', { pageUrl, uuid: playButton.uuid });
    assert.equal(click.clickable, true, JSON.stringify(click));
    assert.equal(click.claimedBy.name, 'PlayButton');
    const miss = await call(client, 'cocos_explain_click', { pageUrl, x: 1, y: 1 });
    const controls = await call(client, 'cocos_list_interactables', { pageUrl });
    assert.deepEqual(controls.nodes.map((node: any) => [node.uuid, node.type, node.point]), [[playButton.uuid, 'Button', click.point]], JSON.stringify(controls));
    assert.equal(miss.claimedBy, null, JSON.stringify(miss));

    const visibility = await call(client, 'cocos_explain_visibility', { pageUrl, uuid: playButton.uuid });
    assert.equal(visibility.visible, true, JSON.stringify(visibility));
    const layout = await call(client, 'cocos_explain_layout', { pageUrl, uuid: playButton.uuid });
    assert.deepEqual(layout.size, { width: 160, height: 60, anchor: { x: 0.5, y: 0.5 } }, JSON.stringify(layout));
    assert.deepEqual(layout.localPosition, { x: 0, y: -100, z: 0 });
    assert.equal(layout.ancestorScale.x, 2);
    assert.equal((await call(client, 'cocos_listener_report', { pageUrl })).version, '2.4.15');
    assert.ok((await call(client, 'cocos_animation_report', { pageUrl })).counts);
    assert.equal((await call(client, 'cocos_dynamic_atlas', { pageUrl })).available, true);
    const assets = await call(client, 'cocos_asset_report', { pageUrl });
    assert.ok(assets.available !== false && assets.assetCount >= 0, JSON.stringify(assets).slice(0, 400));
    const trace = await call(client, 'cocos_event_trace', { pageUrl, durationMs: 200 });
    assert.ok(trace.totalEmits >= 0);
    const profile = await call(client, 'cocos_frame_profile', { pageUrl, frames: 5 });
    assert.ok(profile.sampled >= 2, JSON.stringify(profile));
    assert.ok(profile.drawCalls, JSON.stringify(profile));

    const scaled = await call(client, 'cocos_set_time_scale', { pageUrl, scale: 2 });
    assert.deepEqual([scaled.before.scale, scaled.after.scale], [1, 2], JSON.stringify(scaled));
    assert.equal((await call(client, 'cocos_set_time_scale', { pageUrl, scale: 1 })).after.scale, 1);

    const subtree = await call(client, 'cocos_snapshot_subtree', { pageUrl, uuid: panel.uuid });
    assert.deepEqual(subtree.snapshot.children.map((child: any) => child.name), ['Title', 'Icon', 'PlayButton'], JSON.stringify(subtree));

    const refused = await client.callTool({ name: 'cocos_analyze_batches', arguments: { pageUrl } });
    assert.equal(refused.isError, true);
    assert.equal((refused.structuredContent as any)?.code, 'UNSUPPORTED_ENGINE_VERSION');
  } finally {
    await Promise.allSettled([client.close(), server.close(), browserConnection.close(), launched?.context.close() ?? Promise.resolve()]);
    await closeServer(fixtureServer).catch(() => undefined);
    await rm(profileRoot, { recursive: true, force: true });
  }
});
