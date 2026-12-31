import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import test from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { crc32, gzipSync, inflateSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { sanitizeUrl, validateLocalUrl, validateWebPageUrl, BrowserConnection, InspectorError, chromeUserDataDir, readActivePort } from '../src/browser.js';
import { commands } from '../src/cli.js';
import { captureNode, clickNode, dragNode, fitsImage, fitsResponse, inspectCocos, pressKey, runBridge, sceneDeadline, typeText } from '../src/bridge.js';
import { documentRequestId, networkRequest, networkRequests, recordedSockets, recordRequests, redactBody, redactFrame, redactHeaders, redactText, redactUrl } from '../src/browser-data.js';
import { BudgetExpired, cropPng, inspectorPort, NativeConnection, nativeNetworkRequest, nativeNetworkRequests, nativeSocketFrames, parseCocosLogcat } from '../src/native.js';
import { createServer } from '../src/server.js';
import { ChromeLauncher } from '../src/chrome.js';
import './baseline-test.js';
import './emulation-test.js';

function fakeBrowser(pageUrl = 'http://localhost:3000') {
  let connected = true;
  let onDisconnected: (() => void) | undefined;
  const page = { url: () => pageUrl };
  const contextEvents: string[] = [];
  const context = { pages: () => [page], on: (event: string) => { contextEvents.push(event); } };
  const browser: any = {
    isConnected: () => connected,
    contexts: () => [context],
    on: (event: string, listener: () => void) => {
      if (event === 'disconnected') onDisconnected = listener;
    },
    close: async () => {
      connected = false;
      onDisconnected?.();
    },
  };
  return {
    browser,
    page,
    contextEvents,
    disconnect: () => {
      connected = false;
      onDisconnected?.();
    },
  };
}

function withFakeCocos(run: () => void | Promise<void>): void | Promise<void> {
  class UITransform {
    uuid = 'component-ui';
    enabled = true;
    contentSize = { width: 100, height: 40 };
    anchorPoint = { x: 0.5, y: 0.5 };
  }
  class StatsComponent {
    uuid = 'component-stats';
    enabled = true;
    count = 42;
    title = 'Player';
    tint = { r: 1, g: 2, b: 3, a: 4 };
  }
  const child: any = {
    uuid: 'child-1', name: 'Player', active: true, activeInHierarchy: true, children: [], components: [new UITransform(), new StatsComponent()],
    position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 },
    setPosition(x: number, y: number, z: number) { this.position = { x, y, z }; },
    setRotation(x: number, y: number, z: number, w: number) { this.rotation = { x, y, z, w }; },
    setScale(x: number, y: number, z: number) { this.scale = { x, y, z }; },
    worldPosition: { x: 50, y: 30 },
    secretToken: 'secret-token-value', accessTokens: 'access-tokens-value', refreshToken2: 'refresh-token-value', cookies: 'cookies-value', credentials: 'credentials-value',
    apiKey: 'api-key-value', APIKey: 'upper-api-key-value', apiKey2: 'numbered-api-key-value', privateKey: 'private-key-value', jwt: 'jwt-value', JWTToken: 'jwt-token-value',
    authHeader: 'auth-header-value', sessionId: 'session-value', bearerAuth: 'bearer-value', sessionScore: 12, publicValue: 7,
  };
  child.loop = child;
  const scene = { uuid: 'scene-1', name: 'Scene', active: true, activeInHierarchy: true, children: [child], components: [] };
  const previous = (globalThis as any).cc;
  let paused = false;
  (globalThis as any).cc = {
    ENGINE_VERSION: '3.8.7',
    director: { getScene: () => scene, isPaused: () => paused, pause: () => { paused = true; }, resume: () => { paused = false; } },
    view: { getVisibleSize: () => ({ width: 1280, height: 720 }), getVisibleOrigin: () => ({ x: 0, y: 0 }) },
  };
  try {
    const result = run();
    if (result && typeof (result as Promise<void>).then === 'function') return (result as Promise<void>).finally(() => { (globalThis as any).cc = previous; });
    (globalThis as any).cc = previous;
  } catch (error) {
    (globalThis as any).cc = previous;
    throw error;
  }
}

test('URL policy accepts loopback and rejects unsafe targets', () => {
  assert.equal(validateLocalUrl('http://127.0.0.1:9222').hostname, '127.0.0.1');
  assert.equal(validateLocalUrl('ws://[::1]:9222/devtools/browser/id').hostname, '[::1]');
  assert.throws(() => validateLocalUrl('https://example.com:9222'), /localhost/);
  assert.throws(() => validateLocalUrl('http://user:pass@localhost:9222'), /credentials/);
  assert.throws(() => validateLocalUrl('http://localhost:9222?token=x'), /query/);
  assert.throws(() => validateLocalUrl('file:///tmp/page', true), /protocol/);
  assert.equal(validateWebPageUrl('https://www.example.com/private?page=1').hostname, 'www.example.com');
  assert.throws(() => validateWebPageUrl('file:///tmp/page'), /protocol/);
  assert.throws(() => validateWebPageUrl('https://user:pass@example.com'), /credentials/);
  assert.equal(sanitizeUrl('http://user:pass@localhost:9222/path?token=x#hash'), 'http://localhost:9222/path');
});

test('browser connection shares one pending connect and reconnects after disconnect', async () => {
  const first = fakeBrowser();
  const second = fakeBrowser();
  let resolveConnect: ((browser: any) => void) | undefined;
  let calls = 0;
  const connector = () => {
    calls++;
    if (calls === 1) return new Promise<any>(resolve => { resolveConnect = resolve; });
    return Promise.resolve(second.browser);
  };
  const connection = new BrowserConnection('http://127.0.0.1:9222', 10_000, connector);
  const pending = [connection.page(), connection.page()];
  await Promise.resolve();
  assert.equal(calls, 1);
  resolveConnect!(first.browser);
  assert.deepEqual(await Promise.all(pending), [first.page, first.page]);
  assert.equal(await connection.page(), first.page);
  assert.equal(calls, 1);

  first.disconnect();
  assert.equal(await connection.page(), second.page);
  assert.equal(calls, 2);
  await connection.close();
});

test('browser connection closes a browser resolved during shutdown', async () => {
  const connected = fakeBrowser();
  let resolveConnect: ((browser: any) => void) | undefined;
  const connection = new BrowserConnection(
    'http://127.0.0.1:9222',
    10_000,
    () => new Promise<any>(resolve => { resolveConnect = resolve; }),
  );
  const page = connection.page();
  await Promise.resolve();
  const closing = connection.close();
  resolveConnect!(connected.browser);
  await closing;
  await assert.rejects(page, /closed/);
  assert.equal(connected.browser.isConnected(), false);
  await assert.rejects(() => connection.page(), /closed/);
});

test('browser connection clears a failed pending connect for retry', async () => {
  const recovered = fakeBrowser();
  let rejectConnect: ((error: Error) => void) | undefined;
  let calls = 0;
  const connector = () => {
    calls++;
    if (calls === 1) return new Promise<any>((_resolve, reject) => { rejectConnect = reject; });
    return Promise.resolve(recovered.browser);
  };
  const connection = new BrowserConnection('http://127.0.0.1:9222', 10_000, connector);
  const pending = [connection.page(), connection.page()];
  await Promise.resolve();
  assert.equal(calls, 1);
  rejectConnect!(new Error('connect failed'));
  const failures = await Promise.allSettled(pending);
  assert.ok(failures.every(result => result.status === 'rejected' && result.reason.message === 'connect failed'));

  assert.equal(await connection.page(), recovered.page);
  assert.equal(calls, 2);
  await connection.close();
});

test('explain visibility reads a native node layer behind an accessor', () => withFakeCocos(() => {
  const cc = (globalThis as any).cc;
  class Camera { enabled = true; _visibility = 0b0100; }
  const camera = new Camera();
  (camera.constructor as any).__classname__ = 'cc.Camera';
  // Native nodes keep _layer in C++: an accessor on the prototype, so a data-property read finds nothing.
  class NativeNode { get layer() { return 0b0001; } }
  const node: any = Object.assign(new NativeNode(), { uuid: 'native-1', name: 'Native', active: true, activeInHierarchy: true, children: [], components: [] });
  const scene = cc.director.getScene();
  scene.children.push({ uuid: 'cam-node', name: 'Cam', active: true, activeInHierarchy: true, children: [], components: [camera] }, node);
  const report = inspectCocos({ action: 'explainVisibility', uuid: 'native-1' }) as any;
  assert.equal(report.layer, 1, JSON.stringify(report));
  assert.ok(report.reasons.some((reason: { code: string }) => reason.code === 'LAYER_NOT_RENDERED'), JSON.stringify(report));
}));

test('bridge traverses, finds, and lists fake Cocos data', () => withFakeCocos(() => {
  const tree = inspectCocos({ action: 'sceneTree', maxDepth: 5, maxNodes: 10 }) as any;
  assert.equal(tree.version, '3.8.7');
  assert.equal(tree.scene.children[0].uuid, 'child-1');
  const found = inspectCocos({ action: 'findNode', name: 'Player' }) as any;
  assert.equal(found.matches[0].path, '/Scene/Player');
  const listed = inspectCocos({ action: 'getComponents', uuid: 'child-1' }) as any;
  assert.equal(listed.components[0].type, 'UITransform');
  const context = inspectCocos({ action: 'getNode', uuid: 'child-1' }) as any;
  assert.equal(context.node.path, '/Scene/Player');
  const snapshot = inspectCocos({ action: 'snapshotSubtree', uuid: 'scene-1', maxDepth: 1, maxNodes: 10 }) as any;
  assert.equal(snapshot.snapshot.children[0].uuid, 'child-1');
  assert.equal(snapshot.truncated, false);
  assert.deepEqual(inspectCocos({ action: 'getNodeBounds', uuid: 'child-1' }), { available: false, reason: 'NO_CANVAS', version: '3.8.7', uuid: 'child-1' });
  assert.equal(context.parent.uuid, 'scene-1');
  assert.equal(context.components[1].uuid, 'component-stats');
  const filtered = inspectCocos({ action: 'findNode', nameContains: 'lay', componentType: 'StatsComponent', active: true, pathPrefix: '/Scene' }) as any;
  assert.equal(filtered.matches[0].uuid, 'child-1');
  const byComponent = inspectCocos({ action: 'getProperties', uuid: 'child-1', componentUuid: 'component-stats', maxDepth: 3 }) as any;
  assert.equal(byComponent.componentType, 'StatsComponent');
  assert.equal(byComponent.properties.count, 42);
  const runtime = inspectCocos({ action: 'runtimeInfo' }) as any;
  assert.deepEqual(runtime.scene, { name: 'Scene', uuid: 'scene-1' });
  const diagnostics = inspectCocos({ action: 'runtimeDiagnostics' }) as any;
  assert.equal(diagnostics.nodeCount, 2);
  assert.equal(diagnostics.componentCount, 2);
  assert.equal(diagnostics.maxHierarchyDepth, 1);
  assert.equal(diagnostics.unavailableMetrics.fps, 'UNSUPPORTED_PUBLIC_API');
  assert.deepEqual(diagnostics.render, {});

  // Render metrics come from Root/device backing fields; their public getters must not run.
  class Device { _numDrawCalls = 12; _numTris = 340; _numInstances = 0; }
  class Root { _fps = 59; _frameTime = 0.016; _device = new Device(); }
  for (const proto of [Device.prototype, Root.prototype]) {
    for (const key of ['fps', 'frameTime', 'numDrawCalls', 'numTris', 'device']) Object.defineProperty(proto, key, { get: () => { throw new Error('metric getter ran'); } });
  }
  const director = (globalThis as any).cc.director;
  director._root = new Root();
  const rendered = inspectCocos({ action: 'runtimeDiagnostics' }) as any;
  delete director._root;
  assert.deepEqual(rendered.render, { fps: 59, frameTimeMs: 16, drawCalls: 12, triangles: 340, instances: 0 });
  assert.deepEqual(rendered.unavailableMetrics, { invalidComponentReferences: 'UNSUPPORTED_PUBLIC_API' });
  assert.deepEqual(runtime.visibleSize, { width: 1280, height: 720 });
  assert.deepEqual(runtime.director, { paused: false, running: true });
  assert.equal(runtime.nodeCount, 2);
  assert.deepEqual(inspectCocos({ action: 'setNodeActive', uuid: 'child-1', active: false }), {
    changed: true,
    target: { nodeUuid: 'child-1' },
    before: { active: true },
    after: { active: false },
    runtimeOnly: true,
  });
  assert.deepEqual(inspectCocos({ action: 'setNodeActive', uuid: 'child-1', active: false }), {
    changed: false,
    target: { nodeUuid: 'child-1' },
    before: { active: false },
    after: { active: false },
    runtimeOnly: true,
  });
  assert.deepEqual(inspectCocos({ action: 'setTransform', uuid: 'child-1', position: { x: 1, y: 2, z: 3 }, scale: { x: 2, y: 2, z: 2 } }), {
    changed: true,
    target: { nodeUuid: 'child-1' },
    before: { position: { x: 0, y: 0, z: 0 }, scale: { x: 1, y: 1, z: 1 } },
    after: { position: { x: 1, y: 2, z: 3 }, scale: { x: 2, y: 2, z: 2 } },
    runtimeOnly: true,
  });
  assert.deepEqual(inspectCocos({ action: 'setProperty', uuid: 'child-1', componentUuid: 'component-stats', key: 'count', value: 7 }), {
    changed: true,
    target: { nodeUuid: 'child-1', componentUuid: 'component-stats' },
    before: { value: 42 },
    after: { value: 7 },
    runtimeOnly: true,
  });
  assert.deepEqual(inspectCocos({ action: 'setProperty', uuid: 'child-1', componentUuid: 'component-stats', key: 'tint', value: { r: 4, g: 3, b: 2, a: 1 } }), {
    changed: true,
    target: { nodeUuid: 'child-1', componentUuid: 'component-stats' },
    before: { value: { r: 1, g: 2, b: 3, a: 4 } },
    after: { value: { r: 4, g: 3, b: 2, a: 1 } },
    runtimeOnly: true,
  });
  assert.deepEqual(inspectCocos({ action: 'pause' }), { changed: true, target: {}, before: { paused: false, running: true }, after: { paused: true, running: false }, runtimeOnly: true });
  assert.deepEqual(inspectCocos({ action: 'resume' }), { changed: true, target: {}, before: { paused: true, running: false }, after: { paused: false, running: true }, runtimeOnly: true });

  // Real director.tick skips logic while director-paused, so the step must run unpaused and re-pause.
  const cc = (globalThis as any).cc;
  let frames = 0;
  const pausedDuringStep: boolean[] = [];
  cc.director.getTotalFrames = () => frames;
  cc.game = { isPaused: () => false, step: () => { pausedDuringStep.push(cc.director.isPaused()); frames++; } };
  assert.throws(() => inspectCocos({ action: 'stepFrame' }), /pause the game before stepping/);
  inspectCocos({ action: 'pause' });
  assert.deepEqual(inspectCocos({ action: 'stepFrame', frames: 3 }), { changed: true, target: {}, before: { totalFrames: 0 }, after: { totalFrames: 3 }, runtimeOnly: true });
  assert.deepEqual(pausedDuringStep, [false, false, false]);
  assert.equal(cc.director.isPaused(), true);
}));

test('browser errors list open pages and name the endpoint with a launch hint', async () => {
  const open = fakeBrowser('http://localhost:3000/game?x=1#top');
  const found = new BrowserConnection('http://127.0.0.1:9222', 10_000, async () => open.browser);
  await assert.rejects(found.page('http://localhost:3000/other'), /Local page not found: http:\/\/localhost:3000\/other .*open pages, shown without them: http:\/\/localhost:3000\/game/);
  await found.close();
  const refused = new BrowserConnection('http://127.0.0.1:9333', 10_000, async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9333'); });
  await assert.rejects(refused.page(), /CDP at http:\/\/127\.0\.0\.1:9333\/?: .*ECONNREFUSED.*--remote-debugging-port=<port>.*--cdp-endpoint/);
  await refused.close();
});

test('bridge errors name stale ids, component candidates, method owners, and scene state', () => withFakeCocos(() => {
  const cc = (globalThis as any).cc;
  const stats = cc.director.getScene().children[0].components[1];
  stats.ping = () => 1;
  const message = (request: any) => { try { inspectCocos(request); } catch (error: any) { return String(error.message); } return ''; };
  assert.match(message({ action: 'getNode', uuid: 'Node.1287' }), /^Node not found; Node\.N ids are runtime-assigned.*by path/);
  assert.equal(message({ action: 'getNode', uuid: 'plain-missing' }), 'Node not found');
  assert.match(message({ action: 'getProperties', uuid: 'child-1', componentUuid: 'Comp.1' }), /^Component not found: Comp\.1 on Player; components: UITransform component-ui, StatsComponent component-stats/);
  assert.match(message({ action: 'callMethod', uuid: 'child-1', method: 'missing', args: [] }), /^Invalid mutation: missing is not a method of Node$/);
  const node = cc.director.getScene().children[0];
  assert.match(message({ action: 'callMethod', uuid: 'child-1', method: 'ping', args: [] }), /is not a method of Node; components with ping: StatsComponent component-stats \(pass componentUuid\)/);
  assert.match(message({ action: 'callMethod', uuid: 'child-1', method: '_onExit', args: [] }), /method _onExit is not callable/);
  node.components.push(Object.assign(new (stats.constructor)(), { uuid: 'component-stats-2' }));
  assert.match(message({ action: 'getProperties', uuid: 'child-1', componentType: 'StatsComponent' }), /^Ambiguous component type StatsComponent; pass componentUuid: component-stats, component-stats-2/);
  const getScene = cc.director.getScene;
  cc.director.getScene = () => null;
  assert.match(message({ action: 'sceneTree' }), /^Active Cocos scene not found \(director has no scene yet\); .*retry shortly: cocos_wait_for_property.*cocos_find_node/);
  delete cc.director;
  assert.match(message({ action: 'sceneTree' }), /^Active Cocos scene not found \(no director\)/);
  cc.director = { getScene };
}));

test('property serializer avoids getters, secrets, and cycles', () => withFakeCocos(() => {
  const node = ((globalThis as any).cc.director.getScene()).children[0];
  Object.defineProperty(node, 'dangerous', { enumerable: true, get: () => { throw new Error('getter ran'); } });
  const accessorReference: any = {};
  Object.defineProperty(accessorReference, 'uuid', { enumerable: true, get: () => { throw new Error('reference getter ran'); } });
  node.accessorReference = accessorReference;
  const prototypeReference = Object.create({ uuid: 'prototype-node', children: [], name: 'Prototype Node' });
  node.prototypeReference = prototypeReference;
  // Real Cocos 3.x: uuid/children/name are prototype accessors over _id/_children/_name.
  class EngineNode { _id = 'engine-node'; _name = 'Engine Node'; _children = []; }
  class EngineComponent { _id = 'engine-comp'; node = new EngineNode(); }
  for (const proto of [EngineNode.prototype, EngineComponent.prototype]) {
    for (const key of ['uuid', 'children', 'name']) Object.defineProperty(proto, key, { get: () => { throw new Error('engine getter ran'); } });
  }
  node.engineNode = new EngineNode();
  node.engineComponent = new EngineComponent();
  const result = inspectCocos({ action: 'getProperties', uuid: 'child-1', maxDepth: 3 }) as any;
  const json = JSON.stringify(result);
  assert.equal(result.properties.publicValue, 7);
  for (const secret of ['secret-token-value', 'access-tokens-value', 'refresh-token-value', 'cookies-value', 'credentials-value', 'api-key-value', 'upper-api-key-value', 'numbered-api-key-value', 'private-key-value', 'jwt-value', 'jwt-token-value', 'auth-header-value', 'session-value', 'bearer-value']) {
    assert.equal(json.includes(secret), false);
  }
  assert.equal(result.properties.sessionScore, 12);
  assert.equal(json.includes('getter ran'), false);
  assert.deepEqual(result.properties.accessorReference, {});
  assert.deepEqual(result.properties.prototypeReference, { $type: 'Node', uuid: 'prototype-node', name: 'Prototype Node' });
  assert.equal(result.properties.loop.$type, 'Node');
  assert.deepEqual(result.properties.engineNode, { $type: 'Node', uuid: 'engine-node', name: 'Engine Node' });
  assert.deepEqual(result.properties.engineComponent, { $type: 'Component', uuid: 'engine-comp', type: 'EngineComponent' });
}));

test('property serializer flags destroyed references without isValid', () => withFakeCocos(() => {
  const node = ((globalThis as any).cc.director.getScene()).children[0];
  // Shape after CCObject._destroyImmediate: Destroyed flag set, _children/node nulled, _id kept.
  class Node { _objFlags = 1; _id = 'dead-node'; _name = ''; _children = null; }
  class Button { _objFlags = 1; _id = 'dead-button'; node = null; }
  class Label { _objFlags = 4; _id = 'pending-label'; node = new Node(); }
  for (const proto of [Node.prototype, Button.prototype, Label.prototype]) Object.defineProperty(proto, 'isValid', { get: () => { throw new Error('isValid ran'); } });
  node.staleNode = new Node();
  node.staleButton = new Button();
  node.pendingLabel = new Label();
  node.pendingLabel.node._objFlags = 0;
  const result = inspectCocos({ action: 'getProperties', uuid: 'child-1', maxDepth: 3 }) as any;
  assert.deepEqual(result.properties.staleNode, { $type: 'Node', uuid: 'dead-node', destroyed: true });
  assert.deepEqual(result.properties.staleButton, { $type: 'Button', uuid: 'dead-button', destroyed: true });
  // ToDestroy (1 << 2) is still valid until the end of the frame, matching isValid.
  assert.equal(result.properties.pendingLabel.destroyed, undefined);
}));

test('snapshot stops at the UTF-8 byte budget and asset references collapse', () => withFakeCocos(() => {
  const cc = (globalThis as any).cc;
  const scene = cc.director.getScene();
  scene.children = Array.from({ length: 2_000 }, (_value, index) => ({ uuid: `n-${index}`, name: '猫😀'.repeat(100), children: [], components: [] }));
  const snapshot = inspectCocos({ action: 'snapshotSubtree', uuid: 'scene-1', maxDepth: 2, maxNodes: 5_000 }) as any;
  assert.ok(snapshot.snapshot.children.length > 0 && snapshot.snapshot.children.length < 2_000);
  assert.deepEqual(snapshot.truncationReasons, ['RESPONSE_LIMIT']);
  assert.ok(fitsResponse(snapshot));

  class Asset {}
  class SpriteFrame extends Asset { _name = 'coin'; _uuid = 'frame-1'; vertices = { uv: [0, 1] }; }
  cc.Asset = Asset;
  const holder = { uuid: 'holder', name: 'Holder', children: [], components: [], frame: new SpriteFrame() };
  scene.children = [holder];
  const props = (inspectCocos({ action: 'getProperties', uuid: 'holder', maxDepth: 3 }) as any).properties;
  assert.deepEqual(props.frame, { $type: 'SpriteFrame', name: 'coin', uuid: 'frame-1' });
}));

test('semantic snapshot bounds CJK and emoji before the response envelope', () => withFakeCocos(() => {
  const scene = (globalThis as any).cc.director.getScene();
  scene.children = Array.from({ length: 2_000 }, (_value, index) => ({ uuid: `n-${index}`, name: '猫😀'.repeat(100), children: [], components: [] }));
  const snapshot = inspectCocos({ action: 'semanticSnapshot', maxDepth: 2, maxNodes: 5_000 }) as any;
  assert.ok(snapshot.nodes.length > 0 && snapshot.nodes.length < 2_000);
  assert.equal(snapshot.truncated, true);
  assert.deepEqual(snapshot.truncationReasons, ['RESPONSE_LIMIT']);
  assert.ok(fitsResponse(snapshot));
}));

test('shared path truncation retains the canonical 10,000-character shape', () => withFakeCocos(() => {
  const scene = (globalThis as any).cc.director.getScene();
  scene.name = 'x'.repeat(500);
  let parent = scene;
  for (let index = 0; index < 21; index++) {
    const child = { uuid: `child-${index}`, name: 'x'.repeat(500), children: [], components: [] };
    parent.children = [child];
    parent = child;
  }
  const path = (inspectCocos({ action: 'findNode', uuid: 'child-20' }) as any).matches[0].path;
  assert.equal(path.length, 10_000);
  assert.equal(path.at(-1), '…');
}));

test('semantic snapshot prefers local transform backing fields', () => withFakeCocos(() => {
  const node = (globalThis as any).cc.director.getScene().children[0];
  Object.assign(node, { _lpos: { x: 1, y: 2, z: 3 }, _lrot: { x: 4, y: 5, z: 6, w: 7 }, _lscale: { x: 8, y: 9, z: 10 }, _position: { x: 11, y: 12, z: 13 } });
  const item = (inspectCocos({ action: 'semanticSnapshot', uuid: 'child-1' }) as any).nodes[0];
  assert.deepEqual(item.position, { x: 1, y: 2, z: 3 });
  assert.deepEqual(item.rotation, { x: 4, y: 5, z: 6, w: 7 });
  assert.deepEqual(item.scale, { x: 8, y: 9, z: 10 });
}));

test('capture downscales through CDP when quality steps still exceed the limit', async () => {
  const scales: number[] = [];
  const page: any = {
    evaluate: async (_fn: unknown, request?: unknown) => request
      ? { available: true, visible: true, clippedViewport: { x: 10, y: 20, width: 2_000, height: 1_000 } }
      : [0, 5],
    screenshot: async () => Buffer.alloc(300_000),
    context: () => ({
      newCDPSession: async () => ({
        send: async (_method: string, params: any) => {
          scales.push(params.clip.scale);
          assert.equal(params.clip.y, 25);
          return { data: 'x'.repeat(params.clip.scale > 0.5 ? 300_000 : 1_000) };
        },
        detach: async () => {},
      }),
    }),
  };
  const result = await captureNode(page, 'node') as any;
  assert.deepEqual(scales, [0.75, 0.5]);
  assert.deepEqual({ ...result, data: undefined }, { captured: true, mimeType: 'image/jpeg', data: undefined, width: 2_000, height: 1_000, scale: 0.5 });
});

function pointerPage(events: string[]) {
  return {
    url: () => 'http://127.0.0.1/',
    evaluate: async (_fn: unknown, request?: { uuid: string }) => {
      if (request) { events.push(`bounds:${request.uuid}`); return { x: 50, y: 50 }; }
      return false;
    },
    mouse: {
      move: async (x: number, y: number) => { events.push(`move:${x},${y}`); },
      down: async () => { events.push('down'); },
      up: async () => { events.push('up'); },
    },
  };
}

const flushMicrotasks = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };

test('pointer tools serialize bounds and complete gestures per page, not across pages', async () => {
  const events: string[] = [];
  const page = pointerPage(events);
  const dragging = dragNode(page as any, 'drag', 20, 0, 2, 20);
  const clicking = clickNode(page as any, 'click');
  const other = await clickNode(pointerPage([]) as any, 'other') as any;
  assert.equal(other.clicked, true);
  await Promise.all([dragging, clicking]);
  assert.deepEqual(events, ['bounds:drag', 'move:50,50', 'down', 'move:60,50', 'move:70,50', 'up', 'bounds:click', 'move:50,50', 'down', 'up']);
});

test('type text serializes focus and keyboard input with click and key tools', async () => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const page: any = pointerPage(events);
  page.evaluate = async (_fn: unknown, request?: { action: string; uuid: string }) => {
    if (!request) return false;
    events.push(`${request.action}:${request.uuid}`);
    if (request.action === 'getComponents') return { components: [{ type: 'EditBox' }] };
    if (request.action === 'nodeInputPoint') return { x: 50, y: 50 };
    if (request.action === 'selectEditBox') return true;
    if (request.action === 'getProperties') return { properties: { string: 'text' } };
  };
  page.keyboard = {
    insertText: async () => { events.push('type:start'); await gate; events.push('type:end'); },
    press: async () => { events.push('key'); },
  };
  const typing = typeText(page, 'edit', 'text', false);
  while (!events.includes('type:start')) await new Promise(resolve => setImmediate(resolve));
  const clicking = clickNode(page, 'other');
  const key = pressKey(page, 'Enter');
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!events.includes('nodeInputPoint:other'));
  assert.ok(!events.includes('key'));
  release();
  await Promise.all([typing, clicking, key]);
  assert.ok(events.indexOf('type:end') < events.indexOf('nodeInputPoint:other'));
  assert.ok(events.indexOf('type:end') < events.indexOf('key'));
});

test('type text refuses an unrelated focused input', async () => {
  const events: string[] = [];
  const page: any = pointerPage(events);
  page.evaluate = async (_fn: unknown, request?: { action: string }) => request?.action === 'getComponents' ? { components: [{ type: 'EditBox' }] }
    : request?.action === 'nodeInputPoint' ? { x: 50, y: 50 } : false;
  page.keyboard = { insertText: async () => { throw new Error('wrong input was changed'); } };
  // Keep the negative focus check fast without waiting for real time.
  const now = Date.now;
  let clock = 0;
  Date.now = () => clock += 2_001;
  try { assert.deepEqual(await typeText(page, 'edit', 'text', false), { typed: false, reason: 'NOT_FOCUSED' }); }
  finally { Date.now = now; }
});

test('press key times out on a blocked page', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page: any = pointerPage([]);
  page.evaluate = () => new Promise(() => {});
  const rejected = assert.rejects(pressKey(page, 'Enter'), /Key focus timed out/);
  await flushMicrotasks();
  t.mock.timers.tick(5_000);
  await rejected;
});

test('drag releases input on move failure, preserves the error, and unblocks the next click', async () => {
  const events: string[] = [];
  const page = pointerPage(events);
  const move = page.mouse.move;
  page.mouse.move = async (x, y) => { if (x !== 50) throw new Error('move failed'); await move(x, y); };
  const up = page.mouse.up;
  page.mouse.up = async () => { await up(); throw new Error('cleanup failed'); };
  await assert.rejects(dragNode(page as any, 'drag', 20, 0, 2, 0), /move failed/);
  assert.deepEqual(events, ['bounds:drag', 'move:50,50', 'down', 'up']);
  page.mouse.up = up;
  assert.equal((await clickNode(page as any, 'next') as any).clicked, true);
});

test('drag bounds evaluation times out before sending input', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: string[] = [];
  const page: any = pointerPage(events);
  page.evaluate = () => new Promise(() => {});
  const rejected = assert.rejects(dragNode(page, 'drag', 20, 0), /Page did not answer nodeInputPoint/);
  await flushMicrotasks();
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  t.mock.timers.tick(2_000);
  await rejected;
  assert.deepEqual(events, []);
});

test('drag bounds touch detection and pointer setup are bounded', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const stage of ['detection', 'session'] as const) {
    const events: string[] = [];
    const page: any = pointerPage(events);
    page.evaluate = async (_fn: unknown, request?: unknown) => request ? { x: 50, y: 50 } : stage === 'detection' ? new Promise(() => {}) : true;
    let resolveSession: ((session: unknown) => void) | undefined;
    page.context = () => ({ newCDPSession: () => new Promise(resolve => { resolveSession = resolve; }) });
    const rejected = assert.rejects(dragNode(page, 'drag', 20, 0), stage === 'detection' ? /Touch detection timed out/ : /Pointer session timed out/);
    await flushMicrotasks();
    t.mock.timers.tick(5_000);
    await rejected;
    if (stage === 'session') {
      resolveSession!({ detach: async () => { events.push('detach'); } });
      await flushMicrotasks();
      assert.deepEqual(events, ['detach']);
    } else assert.deepEqual(events, []);
  }
});

test('drag stops after a mouse timeout and bounds pointer release', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: string[] = [];
  const page = pointerPage(events);
  const move = page.mouse.move;
  page.mouse.move = async (x, y) => { await move(x, y); if (x !== 50) await new Promise(() => {}); };
  page.mouse.up = async () => { events.push('up'); await new Promise(() => {}); };
  const rejected = assert.rejects(dragNode(page as any, 'drag', 20, 0, 2, 0), /Mouse move timed out/);
  await flushMicrotasks();
  t.mock.timers.tick(1);
  await flushMicrotasks();
  t.mock.timers.tick(5_000);
  await flushMicrotasks();
  t.mock.timers.tick(5_000);
  await rejected;
  t.mock.timers.tick(10_000);
  await flushMicrotasks();
  assert.deepEqual(events, ['bounds:drag', 'move:50,50', 'down', 'move:60,50', 'up']);
});

test('touch failure releases and detaches the session within bounded time', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const events: string[] = [];
  const page: any = pointerPage(events);
  page.evaluate = async (_fn: unknown, request?: unknown) => request ? { x: 50, y: 50 } : true;
  page.context = () => ({ newCDPSession: async () => ({
    send: async (_method: string, params: { type: string }) => { events.push(params.type); await new Promise(() => {}); },
    detach: async () => { events.push('detach'); await new Promise(() => {}); },
  }) });
  const rejected = assert.rejects(dragNode(page, 'drag', 20, 0), /touchStart timed out/);
  await flushMicrotasks();
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(5_000); await flushMicrotasks(); }
  await rejected;
  assert.deepEqual(events, ['touchStart', 'touchEnd', 'detach']);
});

test('node input point intersects Mask bounds and validates irregular masks with the engine hit test', () => withFakeCocos(() => {
  const cc = (globalThis as any).cc;
  const node = cc.director.getScene().children[0];
  class Canvas {
    width = 1280; height = 720;
    getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720 }; }
  }
  class Mask { _enabled = true; _inverted = false; }
  cc.game = { canvas: new Canvas() };
  cc.Vec2 = class { constructor(public x: number, public y: number) {} };
  const globals = { HTMLCanvasElement: Canvas, innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1 };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  try {
    const mask = new Mask();
    node.parent = { parent: null, worldPosition: { x: 90, y: 30 }, components: [mask, Object.assign(new node.components[0].constructor(), { contentSize: { width: 20, height: 40 } })] };
    let probes = 0;
    node.components[0].hitTest = (point: { x: number; y: number }) => { probes++; return point.x >= 80 && point.x <= 100 && point.y >= 10 && point.y <= 50; };
    assert.deepEqual(inspectCocos({ action: 'nodeInputPoint', uuid: node.uuid }), { x: 90, y: 690 });
    assert.equal(probes, 1);
    node.components[0].hitTest = () => { probes++; return false; };
    probes = 0;
    assert.deepEqual(inspectCocos({ action: 'nodeInputPoint', uuid: node.uuid }), { reason: 'MASKED_OR_OUTSIDE_HIT_AREA' });
    assert.equal(probes, 25);
    mask._inverted = true;
    node.components[0].hitTest = (point: { x: number }) => point.x < 80;
    assert.deepEqual(inspectCocos({ action: 'nodeInputPoint', uuid: node.uuid }), { x: 50, y: 690 });
    mask._enabled = false;
    assert.deepEqual(inspectCocos({ action: 'nodeInputPoint', uuid: node.uuid }), { x: 50, y: 690 });
    mask._enabled = true;
    mask._inverted = false;
    node.parent.worldPosition.x = 200;
    assert.deepEqual(inspectCocos({ action: 'nodeInputPoint', uuid: node.uuid }), { reason: 'MASKED_OR_OUTSIDE_HIT_AREA' });
  } finally {
    for (const key of Object.keys(globals)) {
      const descriptor = previous[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}));

// A 3.x-shaped graph whose viewport pixels mirror world units (y flipped), so hit tests are plain rectangle checks.
function withInteractables(run: (kit: any) => void): void {
  class Canvas {
    width = 1280; height = 720;
    getBoundingClientRect() { return { left: 0, top: 0, width: 1280, height: 720 }; }
  }
  class Component { _enabled = true; get enabled(): boolean { throw new Error('getter ran'); } }
  class UITransform extends Component {
    _contentSize: { width: number; height: number };
    anchorPoint = { x: 0.5, y: 0.5 };
    constructor(private readonly owner: any, width: number, height: number) { super(); this._contentSize = { width, height }; }
    get contentSize() { return this._contentSize; }
    hitTest(point: { x: number; y: number }) {
      return Math.abs(point.x - this.owner.worldPosition.x) <= this._contentSize.width / 2 && Math.abs(point.y - this.owner.worldPosition.y) <= this._contentSize.height / 2;
    }
  }
  class Button extends Component { _interactable = true; get interactable(): boolean { throw new Error('getter ran'); } }
  class Toggle extends Button {}
  class Slider extends Component {}
  class BlockInputEvents extends Component {}
  class Label extends Component {
    constructor(public _string: string) { super(); }
    get string(): string { throw new Error('getter ran'); }
  }
  class EditBox extends Component {
    _string = 'hunter2';
    _inputFlag = 0;
    _textLabel: Label | undefined;
    _placeholderLabel: Label | undefined;
    get string(): string { throw new Error('getter ran'); }
    get placeholder(): string { throw new Error('getter ran'); }
  }
  let ids = 0;
  const make = (name: string, x: number, y: number, components: any[] = [], options: { size?: [number, number]; listens?: boolean; children?: any[] } = {}) => {
    const node: any = { uuid: `n${++ids}`, name, active: true, activeInHierarchy: true, worldPosition: { x, y }, parent: null, children: options.children ?? [] };
    node.components = [new UITransform(node, ...options.size ?? [100, 40]), ...components];
    if (options.listens ?? components.some(component => !(component instanceof Label))) node._eventProcessor = { _isEnabled: true, shouldHandleEventTouch: true };
    for (const child of node.children) child.parent = node;
    return node;
  };
  const scene: any = { uuid: 'scene', name: 'Scene', active: true, activeInHierarchy: true, components: [], children: [] };
  const add = (...nodes: any[]) => { for (const node of nodes) { node.parent = scene; scene.children.push(node); } };
  const cc: any = {
    ENGINE_VERSION: '3.8.8', director: { getScene: () => scene }, game: { canvas: new Canvas() },
    Vec2: class { constructor(public x: number, public y: number) {} },
    view: { getVisibleSize: () => ({ width: 1280, height: 720 }), getVisibleOrigin: () => ({ x: 0, y: 0 }) },
    Button, Toggle, Slider, EditBox, BlockInputEvents,
  };
  const globals = { cc, HTMLCanvasElement: Canvas, innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1 };
  const previous = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  try {
    const list = (input: Record<string, unknown> = {}) => inspectCocos({ action: 'listInteractables', ...input }) as any;
    run({ cc, scene, add, make, list, Button, Toggle, Slider, BlockInputEvents, Label, EditBox, Component });
  } finally {
    for (const key of Object.keys(globals)) {
      const descriptor = previous[key];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

const names = (result: any) => result.nodes.map((node: any) => node.path.split('/').at(-1));

test('list interactables returns reachable controls with type, label and tap point', () => withInteractables(({ add, make, list, Button, Toggle, Slider, Label, Component }) => {
  class StartButton extends Button {}
  class Sound extends Component {}
  add(
    make('Play', 100, 100, [new StartButton()], { children: [make('Caption', 100, 100, [new Label(' Play now ')])] }),
    make('Music', 300, 100, [new Toggle(), new Sound()]),
    make('Volume', 500, 100, [new Slider()]),
    make('Plain', 700, 100, [new Label('not a control')]),
  );
  const result = list();
  assert.deepEqual(result.nodes.map((node: any) => [node.path, node.type, node.text, node.point]), [
    ['/Scene/Play', 'Button', 'Play now', { x: 100, y: 620 }],
    ['/Scene/Music', 'Toggle', undefined, { x: 300, y: 620 }],
    ['/Scene/Volume', 'Slider', undefined, { x: 500, y: 620 }],
  ]);
  assert.deepEqual([result.total, result.blocked, result.truncated, result.truncationReasons, result.version], [3, {}, false, [], '3.8.8']);
}));

test('list interactables counts why each other control is unreachable', () => withInteractables(({ cc, add, make, list, Button, Slider, BlockInputEvents, Component }) => {
  const off = new Button(); off._enabled = false;
  const grey = new Button(); grey._interactable = false;
  const idle = new Slider(); idle._enabled = false;
  const hidden = make('Hidden', 100, 100, [new Button()]); hidden.activeInHierarchy = false;
  class Tap extends Component {}
  add(
    make('Disabled', 100, 300, [off], { listens: false }),
    make('Grey', 300, 300, [grey]),
    make('Idle', 500, 300, [idle], { listens: false }),
    hidden,
    make('Offscreen', 5_000, 300, [new Button()]),
    make('Flat', 700, 300, [new Button()], { size: [0, 40] }),
    make('Deaf', 900, 300, [new Button()], { listens: false }),
    make('Covered', 100, 500, [new Button()]),
    make('Cover', 100, 500, [new Tap()]),
    make('Shielded', 300, 500, [new Button()]),
    make('Shield', 300, 500, [new BlockInputEvents()]),
  );
  const result = list();
  assert.deepEqual(result.nodes, []);
  assert.equal(result.total, 0);
  assert.deepEqual(result.blocked, { BUTTON_DISABLED: 1, BUTTON_NOT_INTERACTABLE: 1, COMPONENT_DISABLED: 1, INACTIVE: 1, OUTSIDE_VIEWPORT: 1, ZERO_SIZE: 1, NO_TOUCH_LISTENER: 1, COVERED_BY_OTHER_NODE: 1, BLOCKED_BY_BLOCK_INPUT_EVENTS: 1 });
  cc.director.getScene().children.length = 0;
  assert.deepEqual(list().blocked, {});
}));

test('list interactables lets a touch bubble from a descendant only past nodes that do not stop it', () => withInteractables(({ add, make, list, Button, Slider, EditBox, BlockInputEvents, Component }) => {
  class Tap extends Component {}
  const grey = () => Object.assign(new Button(), { _interactable: false });
  const off = Object.assign(new BlockInputEvents(), { _enabled: false });
  const parent = (name: string, x: number, child: any[], options = {}) => make(name, x, 100, [new Button()], { children: [make(`${name}Child`, x, 100, child, options)] });
  add(
    parent('Bubbles', 100, [new Tap()]),
    parent('PastGrey', 250, [grey()]),
    parent('PastOffBlocker', 400, [new Tap(), off]),
    parent('UnderButton', 550, [new Button()]),
    parent('UnderSlider', 700, [new Slider()]),
    parent('UnderEditBox', 850, [new EditBox()]),
    parent('UnderBlocker', 1_000, [new BlockInputEvents()]),
    make('Deep', 1_150, 100, [new Button()], { children: [make('Middle', 1_150, 100, [new BlockInputEvents()], { size: [1, 1], listens: false, children: [make('Leaf', 1_150, 100, [new Tap()])] })] }),
  );
  const result = list();
  assert.deepEqual(names(result), ['Bubbles', 'PastGrey', 'PastOffBlocker', 'UnderButtonChild', 'UnderSliderChild', 'UnderEditBoxChild']);
  assert.deepEqual(result.blocked, { BUTTON_NOT_INTERACTABLE: 1, COVERED_BY_OTHER_NODE: 3, BLOCKED_BY_BLOCK_INPUT_EVENTS: 2 });
}));

test('list interactables never reports what was typed into an EditBox', () => withInteractables(({ cc, add, make, list, Button, Label, EditBox }) => {
  const box = new EditBox();
  const typed = new Label('hunter2');
  const placeholder = new Label('Password');
  box._textLabel = typed;
  box._placeholderLabel = placeholder;
  const field = make('Password', 100, 100, [box], { children: [make('TEXT_LABEL', 100, 100, [typed]), make('PLACEHOLDER_LABEL', 100, 100, [placeholder])] });
  // A text label kept outside its box, a placeholder that is the text label, and a box under a labelless button.
  const remote = new EditBox(); const mirror = new Label('hunter2'); remote._textLabel = mirror;
  const shared = new EditBox(); const both = new Label('hunter2'); shared._textLabel = both; shared._placeholderLabel = both;
  add(
    field,
    make('Mirror', 300, 100, [new Button()], { children: [make('Echo', 300, 100, [mirror])] }),
    make('Remote', 500, 100, [remote]),
    make('Shared', 700, 100, [shared]),
    make('Wrap', 900, 100, [new Button()], { size: [200, 40], children: [make('Inner', 960, 100, [new EditBox()], { size: [20, 20], children: [make('TEXT_LABEL', 960, 100, [new Label('hunter2')])] })] }),
  );
  const result = list();
  assert.deepEqual(result.nodes.map((node: any) => [node.path, node.type, node.text]), [
    ['/Scene/Password', 'EditBox', 'Password'],
    ['/Scene/Mirror', 'Button', undefined],
    ['/Scene/Remote', 'EditBox', undefined],
    ['/Scene/Shared', 'EditBox', undefined],
    ['/Scene/Wrap', 'Button', undefined],
    ['/Scene/Wrap/Inner', 'EditBox', undefined],
  ]);
  assert.equal(JSON.stringify(result).includes('hunter2'), false);
  // Release builds may not export the class; the registered name still identifies it.
  delete cc.EditBox;
  (EditBox as any).__classname__ = 'cc.EditBox';
  assert.equal(list().nodes[0].type, 'EditBox');
  assert.equal(JSON.stringify(list()).includes('hunter2'), false);
}));

test('list interactables follows camera priority, filters by path, and bounds its output', () => withInteractables(({ cc, scene, add, make, list, Button, Label }) => {
  const low = make('Low', 100, 100, [new Button()]);
  const high = make('High', 100, 100, [new Button()]);
  cc.director.root = { batcher2D: { getFirstRenderCamera: (node: any) => ({ priority: node === low ? 2 : 1 }) } };
  add(low, high);
  assert.deepEqual(names(list()), ['Low']);
  scene.children.length = 0;
  delete cc.director.root;
  add(...Array.from({ length: 6 }, (_, index) => make('Same', 100 + index * 150, 300, [new Button()])), make('Other', 100, 600, [new Button()]));
  const limited = list({ limit: 4, pathPrefix: '/Scene/Same' });
  assert.deepEqual([limited.nodes.length, limited.total, limited.truncated, limited.truncationReasons], [4, 6, true, ['NODE_LIMIT']]);
  assert.equal(new Set(limited.nodes.map((node: any) => node.uuid)).size, 4, 'uuid tells duplicate paths apart');
  assert.equal(list({ limit: 6, pathPrefix: '/Scene/Same' }).truncated, false);
  assert.equal(list({ pathPrefix: '/Nowhere' }).total, 0);
  scene.children.length = 0;
  add(...Array.from({ length: 200 }, (_, index) => make('"'.repeat(500) + index, 10 + index * 5, 100, [new Button()], { size: [4, 4], children: [make('Caption', 10 + index * 5, 100, [new Label('"'.repeat(2_000))])] })));
  const big = list({ limit: 200 });
  assert.equal(big.total, 200);
  assert.ok(big.nodes.length > 0 && big.nodes.length < 200);
  assert.equal(big.nodes[0].text.length, 200);
  assert.deepEqual(big.truncationReasons, ['RESPONSE_LIMIT']);
  assert.equal(fitsResponse(big), true);
}));

test('list interactables reads the 2.x backing fields', () => withInteractables(({ cc, scene }) => {
  cc.ENGINE_VERSION = '2.4.15';
  class Button { _enabled = true; _N$interactable = true; }
  class EditBox { _enabled = true; _string = 'hunter2'; textLabel = { _string: 'hunter2' }; placeholderLabel: any; }
  class Label { constructor(public _string: string) {} }
  Object.assign(cc, { Button, EditBox });
  const make = (name: string, x: number, components: any[]) => ({
    uuid: name, name, active: true, activeInHierarchy: true, children: [] as any[], parent: scene, _components: components, _touchListener: {},
    width: 100, height: 40, anchorX: 0.5, anchorY: 0.5, _contentSize: { width: 100, height: 40 },
    convertToWorldSpaceAR: (point: { x: number; y: number }) => ({ x: x + point.x, y: 100 + point.y }),
    _hitTest: (point: { x: number; y: number }) => Math.abs(point.x - x) <= 50 && Math.abs(point.y - 100) <= 20,
  });
  const grey = Object.assign(new Button(), { _N$interactable: false });
  const box = new EditBox();
  box.placeholderLabel = new Label('Name');
  const input = make('Input', 500, [box]);
  input.children.push({ ...make('TEXT_LABEL', 500, [new Label('hunter2')]), _touchListener: undefined, parent: input });
  scene._components = [];
  scene.children.push(make('Play', 100, [new Button()]), make('Grey', 300, [grey]), input);
  const result = inspectCocos({ action: 'listInteractables' }) as any;
  assert.deepEqual(result.nodes.map((node: any) => [node.uuid, node.type, node.text, node.point]), [['Play', 'Button', undefined, { x: 100, y: 620 }], ['Input', 'EditBox', 'Name', { x: 500, y: 620 }]]);
  assert.deepEqual(result.blocked, { BUTTON_NOT_INTERACTABLE: 1 });
}));

test('MCP list interactables validates input and forwards it', async () => {
  const requests: any[] = [];
  const page: any = { url: () => 'http://localhost:3000', evaluate: async (_fn: unknown, request: any) => { requests.push(request); return { nodes: [] }; } };
  const server = createServer({ page: async () => page, close: async () => {} } as any);
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (arguments_: Record<string, unknown>) => client.callTool({ name: 'cocos_list_interactables', arguments: arguments_ }) as Promise<any>;
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    assert.equal((await call({ pathPrefix: '', limit: 200 })).isError, undefined);
    assert.deepEqual(requests, [{ action: 'listInteractables', pathPrefix: undefined, limit: 200 }]);
    for (const arguments_ of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { limit: '5' }, { pathPrefix: 7 }, { path: '/a' }]) assert.equal((await call(arguments_)).isError, true, JSON.stringify(arguments_));
    assert.equal(requests.length, 1);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('method references reject truncated path and component lookups', () => withFakeCocos(() => {
  const scene = (globalThis as any).cc.director.getScene();
  scene.choose = () => { throw new Error('must not call'); };
  scene.children = Array.from({ length: 5_000 }, (_, i) => ({ uuid: `node-${i}`, name: i === 0 || i === 4_999 ? 'Duplicate' : `node-${i}`, children: [], components: i === 4_999 ? [{ uuid: 'late-component' }] : [] }));
  assert.throws(() => inspectCocos({ action: 'callMethod', uuid: scene.uuid, method: 'choose', args: [{ $path: '/Scene/Duplicate' }] }), /path lookup exceeded traversal limit/);
  assert.throws(() => inspectCocos({ action: 'callMethod', uuid: scene.uuid, method: 'choose', args: [{ $component: 'late-component' }] }), /Component not found within traversal limit/);
}));

test('method calls redact exceptions, handle rejected promises, and clear timers', async () => withFakeCocos(async () => {
  const node = (globalThis as any).cc.director.getScene().children[0];
  node.fail = () => { throw new Error('Bearer very-secret-token'); };
  node.reject = () => Promise.reject(new Error('password=secret'));
  node.succeed = () => Promise.resolve('done');
  const call = (method: string, awaitMs?: number) => inspectCocos({ action: 'callMethod', uuid: node.uuid, method, args: [], awaitMs }) as any;
  assert.deepEqual(call('fail').threw, { name: 'Error', message: '[redacted]' });
  assert.deepEqual((await call('reject', 100)).threw, { name: 'Error', message: '[redacted]' });
  assert.equal(call('reject').pending, true);
  await new Promise(resolve => setImmediate(resolve));
  const original = globalThis.clearTimeout;
  let cleared = 0;
  globalThis.clearTimeout = ((timer: ReturnType<typeof setTimeout>) => { cleared++; original(timer); }) as typeof clearTimeout;
  try { assert.equal((await call('succeed', 30_000)).result.value, 'done'); assert.equal(cleared, 1); }
  finally { globalThis.clearTimeout = original; }
}));

test('transform validates setters first and reports partial mutations', () => withFakeCocos(() => {
  const node = (globalThis as any).cc.director.getScene().children[0];
  node.setRotation = undefined;
  assert.throws(() => inspectCocos({ action: 'setTransform', uuid: node.uuid, position: { x: 1, y: 2, z: 3 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }), /node.setRotation is unavailable/);
  assert.deepEqual(node.position, { x: 0, y: 0, z: 0 });
  node.setRotation = () => { throw new Error('secret'); };
  const result = inspectCocos({ action: 'setTransform', uuid: node.uuid, position: { x: 1, y: 2, z: 3 }, rotation: { x: 0, y: 0, z: 0, w: 1 } }) as any;
  assert.equal(result.partial, true);
  assert.equal(result.failed, 'rotation');
  assert.deepEqual(result.after.position, { x: 1, y: 2, z: 3 });
  assert.ok(!JSON.stringify(result).includes('secret'));
}));

test('scene tree stops traversing once maxNodes is reached', () => withFakeCocos(() => {
  const scene = (globalThis as any).cc.director.getScene();
  let reads = 0;
  scene.children = Array.from({ length: 100 }, (_value, index) => {
    const child = { uuid: `child-${index}`, name: `Child ${index}`, active: true, activeInHierarchy: true, components: [] };
    Object.defineProperty(child, 'children', { enumerable: true, get: () => { reads++; return []; } });
    return child;
  });
  const result = inspectCocos({ action: 'sceneTree', maxDepth: 5, maxNodes: 2 }) as any;
  assert.equal(result.nodeCount, 2);
  assert.equal(result.truncated, true);
  assert.equal(reads, 1);
}));

test('property serializer bounds inspected keys including skipped values', () => withFakeCocos(() => {
  const node = ((globalThis as any).cc.director.getScene()).children[0];
  for (let index = 0; index < 1_100; index++) node[`_${index}`] = index;
  const result = inspectCocos({ action: 'getProperties', uuid: 'child-1', maxDepth: 3 }) as any;
  assert.equal(result.propertyCount, 1_000);
  assert.equal(result.truncated, true);
}));

test('property serializer reports string and depth truncation', () => withFakeCocos(() => {
  const node = ((globalThis as any).cc.director.getScene()).children[0];
  node.longText = 'x'.repeat(2_001);
  node.nested = { child: { value: 1 } };
  const result = inspectCocos({ action: 'getProperties', uuid: 'child-1', maxDepth: 1 }) as any;
  assert.equal(result.properties.longText.length, 2_000);
  assert.equal(result.properties.nested, '[MaxDepth]');
  assert.equal(result.truncated, true);
}));

test('property serializer returns top-level primitives at maxDepth 0', () => withFakeCocos(() => {
  const node = ((globalThis as any).cc.director.getScene()).children[0];
  node.nested = { value: 1 };
  const result = inspectCocos({ action: 'getProperties', uuid: 'child-1', maxDepth: 0 }) as any;
  assert.equal(result.properties.publicValue, 7);
  assert.equal(result.properties.nested, '[MaxDepth]');
}));

test('property serializer exposes allowlisted display fields without getters', () => withFakeCocos(() => {
  const cc = (globalThis as any).cc;
  class Label { uuid = 'component-label'; node = {}; _string = 'Balance: 100'; _secretToken = 'hidden'; }
  Object.defineProperty(Label.prototype, 'string', { get: () => { throw new Error('getter ran'); } });
  class Button { uuid = 'component-button'; node = {}; _interactable = false; }
  class Sprite { uuid = 'component-sprite'; node = {}; _spriteFrame = { _name: 'coin', _uuid: 'frame-1', _texture: {} }; }
  Object.assign(cc, { Label, Button, Sprite });
  const node = cc.director.getScene().children[0];
  node.components.push(new Label(), new Button(), new Sprite());
  const read = (componentUuid: string) => (inspectCocos({ action: 'getProperties', uuid: 'child-1', componentUuid, maxDepth: 1 }) as any).properties;
  assert.equal(read('component-label').string, 'Balance: 100');
  assert.equal(JSON.stringify(read('component-label')).includes('hidden'), false);
  assert.equal(read('component-button').interactable, false);
  assert.deepEqual(read('component-sprite').spriteFrame, { $type: 'SpriteFrame', name: 'coin', uuid: 'frame-1' });
  assert.equal(read('component-stats').string, undefined);
}));

test('findNode matches the visible text of Label and RichText without running getters', () => withFakeCocos(() => {
  const cc = (globalThis as any).cc;
  class Label { uuid = 'component-label'; node = {}; _string = '  Play now '; }
  Object.defineProperty(Label.prototype, 'string', { get: () => { throw new Error('getter ran'); } });
  Object.assign(cc, { Label });
  cc.director.getScene().children[0].components.push(new Label());
  const find = (filter: Record<string, unknown>) => (inspectCocos({ action: 'findNode', ...filter }) as any).matches;
  assert.deepEqual(find({ text: 'Play now' }).map((match: any) => [match.uuid, match.text]), [['child-1', 'Play now']]);
  assert.equal(find({ text: 'Play' }).length, 0, 'text is exact');
  assert.equal(find({ textContains: 'ay no' }).length, 1);
  assert.equal(find({ textContains: 'nope' }).length, 0);
  assert.equal(find({ text: 'Play now', componentType: 'StatsComponent' }).length, 1);
  assert.equal(find({ name: 'Player' })[0].text, undefined, 'text only appears when asked for');
}));

test('MCP click by text resolves the one visible node and refuses duplicates', async () => {
  const clicks: string[] = [];
  const shown = (uuid: string, activeInHierarchy = true) => ({ uuid, path: `/${uuid}`, activeInHierarchy });
  let matches: any[] = [];
  const page: any = {
    url: () => 'http://localhost:3000',
    mouse: { move: async () => {}, down: async () => { clicks.push('down'); }, up: async () => {} },
    evaluate: async (_fn: unknown, request: any) => {
      if (!request) return 0;
      if (request.action === 'findNode') { assert.equal(request.text, 'Play'); return { matches }; }
      if (request.action === 'nodeInputPoint') return { x: 1, y: 1 };
      throw new Error(`unexpected ${request.action}`);
    },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const run = async (step: unknown) => (await client.callTool({ name: 'cocos_run_steps', arguments: { steps: [step] } }) as any);
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    matches = [shown('closed-popup', false), shown('btn')];
    assert.equal((await run({ do: 'click', text: 'Play' })).structuredContent.completed, true);
    assert.equal(clicks.length, 1, 'the hidden duplicate is ignored');
    matches = [shown('a'), shown('b')];
    const ambiguous = await run({ do: 'click', text: 'Play' });
    assert.equal(ambiguous.structuredContent.steps[0].ok, false);
    assert.match(ambiguous.structuredContent.steps[0].reason, /AMBIGUOUS_NODE: Text "Play" shows on 2 nodes/);
    assert.equal(clicks.length, 1, 'an ambiguous text never clicks');
    matches = [];
    assert.match((await run({ do: 'click', text: 'Play' })).structuredContent.steps[0].reason, /NODE_NOT_FOUND: Node not found with text "Play"/);
    assert.equal((await run({ do: 'click', text: 'Play', ifPresent: true })).structuredContent.steps[0].skipped, true);
    for (const step of [{ do: 'click' }, { do: 'click', text: 'Play', path: '/a' }, { do: 'click', text: '' }]) {
      const result = await run(step);
      assert.equal(result.isError || result.structuredContent.completed === false, true, JSON.stringify(step));
    }
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('browser connection retries IPv6 loopback and hints at port collisions', async () => {
  const ipv6 = fakeBrowser();
  const tried: string[] = [];
  const connection = new BrowserConnection('http://127.0.0.1:9222', 10_000, async endpoint => {
    tried.push(endpoint);
    if (endpoint.includes('[::1]')) return ipv6.browser;
    throw new Error('Unexpected status 404');
  });
  assert.equal(await connection.page(), ipv6.page);
  assert.deepEqual(tried, ['http://127.0.0.1:9222', 'http://[::1]:9222']);
  await connection.close();
  const failing = new BrowserConnection('http://127.0.0.1:9222', 10_000, async () => { throw new Error('Unexpected status 404'); });
  await assert.rejects(() => failing.page(), /chrome:\/\/inspect/);
  await failing.close();
});

test('runBridge rejects with EVALUATE_TIMEOUT when the page never answers', async () => {
  const page = { url: () => 'http://127.0.0.1/', evaluate: () => new Promise(() => {}) } as any;
  await assert.rejects(() => runBridge(page, { action: 'sceneTree' }, 20), (error: any) => error.code === 'EVALUATE_TIMEOUT' && /sceneTree/.test(error.message) && /blocked/.test(error.message));
});

test('runBridge bounds oversized encoded responses', async () => {
  const page = { evaluate: async () => ({ payload: '\\'.repeat(100_000) }) } as any;
  assert.deepEqual(await runBridge(page, { action: 'sceneTree' }), {
    truncated: true,
    truncationReasons: ['RESPONSE_LIMIT'],
  });
});

test('bridge rejects unsupported engine versions', () => {
  (globalThis as any).cc = { ENGINE_VERSION: '1.10.2', director: { getScene: () => ({}) } };
  assert.throws(() => inspectCocos({ action: 'sceneTree' }), /2\.x\/3\.x/);
  delete (globalThis as any).cc;
});

test('bridge reads the 2.x scene tree and rejects actions without a 2.x mapping', () => {
  const child = { uuid: 'c', name: 'Child', active: true, activeInHierarchy: true, children: [], _components: [] };
  (globalThis as any).cc = { ENGINE_VERSION: '2.4.15', director: { getScene: () => ({ uuid: 's', name: 'Scene', children: [child], _components: [] }) } };
  try {
    const tree = inspectCocos({ action: 'sceneTree' }) as any;
    assert.equal(tree.version, '2.4.15');
    assert.equal(tree.scene.children[0].name, 'Child');
    assert.throws(() => inspectCocos({ action: 'analyzeBatches' }), /Unsupported on Cocos 2\.x: analyzeBatches/);
  } finally {
    delete (globalThis as any).cc;
  }
});

test('MCP explain click accepts exactly one node target or a coordinate pair', async () => {
  const page: any = {
    url: () => 'http://localhost:3000',
    evaluate: async (_fn: unknown, request: any) => request.action === 'findNode'
      ? { matches: [{ uuid: 'path-node' }] }
      : { target: request.uuid ?? { x: request.x, y: request.y } },
  };
  const browser: any = { page: async () => page, close: async () => {} };
  const server = createServer(browser);
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (arguments_: Record<string, unknown>) => client.callTool({ name: 'cocos_explain_click', arguments: arguments_ }) as Promise<any>;
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    assert.equal((await call({ uuid: 'node' })).structuredContent.target, 'node');
    assert.equal((await call({ path: '/Scene/Node' })).structuredContent.target, 'path-node');
    assert.deepEqual((await call({ x: 10, y: 20 })).structuredContent.target, { x: 10, y: 20 });
    assert.equal((await call({ uuid: 'node', path: '/Scene/Node' })).structuredContent.target, 'node');
    for (const arguments_ of [{}, { uuid: 'node', x: 10, y: 20 }, { x: 10 }, { path: '' }]) assert.equal((await call(arguments_)).isError, true);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('MCP treats blank optionals as omitted, names missing targets, lists accepted keys, and polls wait_for_property through a vanished node', async () => {
  let polls = 0;
  const page: any = {
    url: () => 'http://localhost:3000',
    evaluate: async (_fn: unknown, request: any) => {
      if (request.action === 'findNode') return { matches: ++polls < 3 ? [] : [{ uuid: 'late-node' }] };
      return { properties: { state: 'ready' } };
    },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any);
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (name: string, arguments_: Record<string, unknown>) => client.callTool({ name, arguments: arguments_ }) as Promise<any>;
  const text = (result: any) => JSON.stringify(result.content);
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    assert.equal((await call('cocos_get_node', { uuid: 'node', path: '' })).isError, undefined);
    assert.match(text(await call('cocos_get_node', { uuid: '', path: '' })), /Provide uuid or path(?!, not both)/);
    const both = await call('cocos_get_node', { uuid: 'a', path: '/b' });
    assert.equal(both.isError, undefined);
    assert.match(text(both), /used uuid and ignored path/);
    assert.match(text(await call('cocos_scene_tree', { bogus: 2 })), /accepted: pageUrl, maxDepth, maxNodes/);
    const waited = (await call('cocos_wait_for_property', { path: '/Scene/Late', key: 'state', equals: 'ready', timeoutMs: 5_000, intervalMs: 50 })).structuredContent;
    assert.deepEqual({ matched: waited.matched, polls: waited.polls }, { matched: true, polls: 3 });
    polls = -1_000;
    const gone = (await call('cocos_wait_for_property', { path: '/Scene/Gone', key: 'state', equals: 'ready', timeoutMs: 100, intervalMs: 50 })).structuredContent;
    assert.equal(gone.matched, false);
    assert.match(gone.gone, /Node not found/);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('MCP forgives guessed keys, loose equals, and Comp ids, and explains the rest', async () => {
  let property: unknown = true;
  const seen: any[] = [];
  const page: any = {
    url: () => 'http://localhost:3000',
    evaluate: async (_fn: unknown, request: any) => {
      seen.push(request);
      return request.action === 'getProperties' ? { properties: { state: property } } : { matches: [] };
    },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowBrowserData: true, allowMethodCall: true, allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (name: string, arguments_: Record<string, unknown>) => client.callTool({ name, arguments: arguments_ }) as Promise<any>;
  const text = (result: any) => JSON.stringify(result.content);
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    // Unambiguous aliases are accepted with a note.
    const find = await call('cocos_find_node', { name: 'x', activeOnly: true });
    assert.equal(find.isError, undefined);
    assert.equal(seen.at(-1).active, true);
    assert.match(text(find), /activeOnly was read as active/);
    const wait = await call('cocos_wait_for_property', { uuid: 'n', key: 'state', value: 'true', timeoutMs: 100 });
    assert.equal(wait.structuredContent.matched, true);
    assert.match(text(wait), /value was read as equals/);
    assert.equal((await call('cocos_wait_for_property', { uuid: 'n', property: 'state', equals: 'true', timeoutMs: 100 })).structuredContent.matched, true);
    assert.doesNotMatch(text(await call('cocos_console_messages', { level: 'warn' })), /Unrecognized|Invalid arguments/);
    // A canonical key wins over its alias: the alias stays an error with a hint.
    assert.match(text(await call('cocos_wait_for_property', { uuid: 'n', key: 'state', equals: true, value: 1 })), /Unrecognized key\(s\): value.*value: did you mean equals/);
    // Loose equals: type mismatch matches by string form, a real mismatch still times out.
    property = 8000;
    assert.equal((await call('cocos_wait_for_property', { uuid: 'n', key: 'state', equals: '8000', timeoutMs: 100 })).structuredContent.matched, true);
    assert.equal((await call('cocos_wait_for_property', { uuid: 'n', key: 'state', equals: '8001', timeoutMs: 100, intervalMs: 50 })).structuredContent.matched, false);
    assert.match(text(await call('cocos_wait_for_property', { uuid: 'n', key: 'state', equals: 1, timeoutMs: 60_000 })), /timeoutMs max is 30000/);
    // Both uuid and path: uuid wins, with a note.
    const before = seen.length;
    const both = await call('cocos_get_properties', { uuid: 'n', path: '/Scene/N' });
    assert.equal(both.isError, undefined);
    assert.ok(seen.slice(before).every(request => request.action !== 'findNode'));
    assert.match(text(both), /used uuid and ignored path/);
    // Comp.N as a node uuid.
    const comp = await call('cocos_get_properties', { uuid: 'Comp.5479' });
    assert.equal(comp.isError, true);
    assert.match(text(comp), /component id.*componentUuid/);
    assert.match(text(await call('cocos_get_node', { uuid: 'Comp.5' })), /component id.*owns it/);
    // Per-tool hints for keys with no alias.
    assert.match(text(await call('cocos_scene_tree', { path: '/A' })), /path: cocos_scene_tree has no subtree root.*cocos_snapshot_subtree/);
    assert.match(text(await call('cocos_snapshot_subtree', { uuid: 'n', depth: 2 })), /depth was read as maxDepth/);
    assert.match(text(await call('cocos_get_properties', { uuid: 'n', component: 'cc.Label' })), /component: did you mean componentType or componentUuid/);
    assert.match(text(await call('cocos_get_properties', { uuid: 'n', keys: ['a'] })), /keys: not supported/);
    assert.match(text(await call('cocos_call_method', { uuid: 'n', method: 'm', componentType: 'cc.Label' })), /componentType: only componentUuid is accepted/);
    assert.match(text(await call('cocos_console_messages', { level: 'error', types: ['log'] })), /level: did you mean types/);
    // Self-guiding errors: wrong keys, target, enum values.
    assert.match(text(await call('cocos_get_properties', { componentType: 'cc.Label' })), /Provide uuid or path of the NODE.*never replace the target/);
    assert.match(text(await call('cocos_set_property', { uuid: 'n', componentType: 'cc.Label', key: 'string', value: 'x' })), /componentType: only componentUuid is accepted/);
    assert.match(text(await call('cocos_capture_node', { uuid: 'n', maxWidth: 100 })), /maxWidth: not supported.*maxBytes/);
    assert.match(text(await call('cocos_find_node', { match: 'x' })), /match: not supported.*nameContains/);
    assert.match(text(await call('cocos_wait_for_property', { uuid: 'n', key: 'state', equals: 1, timeoutMs: 60_000 })), /timeoutMs max is 30000; call again/);
    assert.match(text(await call('cocos_storage', { area: 'list' })), /area must be one of: local, session, cookies/);
    assert.match(text(await call('cocos_storage', { action: 'list', area: 'local' })), /action: not supported.*area: local, session, or cookies/);
    const tools = (await client.listTools()).tools;
    assert.match(tools.find(tool => tool.name === 'cocos_set_property')?.description ?? '', /cocos_call_method/);
    assert.match(tools.find(tool => tool.name === 'cocos_wait_for_property')?.description ?? '', /timeoutMs 100\.\.30000/);
    assert.match(text(await call('cocos_find_node', { name: 'x', type: 'cc.Label' })), /Unrecognized key\(s\): type; accepted:/);
    // Stale-id note is in the tool descriptions.
    const described = (await client.listTools()).tools.find(tool => tool.name === 'cocos_get_node')!;
    assert.match(described.description!, /Node\.N and Comp\.N ids are runtime-assigned/);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('browser selects a page by path when pageUrl omits the query, and explains a non-standard CDP host', async () => {
  const one = new BrowserConnection('http://127.0.0.1:9222', 10_000, async () => fakeBrowser('http://127.0.0.1:7456/?smoke=popup').browser);
  assert.equal((await one.page('http://127.0.0.1:7456/')).url(), 'http://127.0.0.1:7456/?smoke=popup');
  await assert.rejects(one.page('http://127.0.0.1:7456/?smoke=other'), /PAGE_NOT_FOUND|Local page not found/);
  await one.close();
  const two = new BrowserConnection('http://127.0.0.1:9222', 10_000, async () => {
    const a = fakeBrowser('http://127.0.0.1:7456/?smoke=a').browser;
    const b = fakeBrowser('http://127.0.0.1:7456/?smoke=b').browser;
    return { ...a, contexts: () => [...a.contexts(), ...b.contexts()] } as any;
  });
  await assert.rejects(two.page('http://127.0.0.1:7456/'), /Local page not found/);
  await two.close();
  let options: any;
  const embedded = new BrowserConnection('http://127.0.0.1:9222', 10_000, async (_endpoint, opts) => { options = opts; throw new Error('Browser.setDownloadBehavior: Browser context management is not supported.'); });
  await assert.rejects(embedded.page(), /not a standard Chromium remote-debugging browser.*--user-data-dir.*launch.*--cdp-endpoint/);
  assert.equal(options.noDefaults, true);
  await embedded.close();
});

test('MCP generic browser tools require opt-in and read bounded remote page text', async () => {
  const remotePage: any = {
    url: () => 'https://www.example.com/workspace?secret=hidden',
    title: async () => 'Workspace Authorization: Bearer title-secret-value',
    evaluate: async (_fn: unknown, input: any) => ({
      title: 'Workspace',
      text: 'Authorization: Bearer abcdefghijklmnop visible content',
      textTruncated: false,
      elements: [{ tag: 'h1', text: 'Private page' }, { tag: 'a', href: 'https://example.com/path?token=secret', text: 'Link' }],
      elementsTruncated: false,
      input,
    }),
  };
  const browser: any = {
    pages: async () => [],
    webPages: async () => [remotePage],
    webPage: async (url?: string) => {
      if (url && url !== remotePage.url()) throw new Error('unexpected URL');
      return remotePage;
    },
    close: async () => {},
  };
  const connect = async (allowWebPages: boolean) => {
    const server = createServer(browser, { allowWebPages });
    const client = new Client({ name: 'self-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { server, client };
  };
  const disabled = await connect(false);
  try {
    assert.ok((await disabled.client.listTools()).tools.every(tool => !tool.name.startsWith('browser_')));
  } finally {
    await Promise.allSettled([disabled.client.close(), disabled.server.close()]);
  }
  const enabled = await connect(true);
  try {
    const names = (await enabled.client.listTools()).tools.map(tool => tool.name);
    assert.ok(names.includes('browser_list_pages'));
    assert.ok(names.includes('browser_page_snapshot'));
    const listed = await enabled.client.callTool({ name: 'browser_list_pages', arguments: {} }) as any;
    assert.deepEqual(listed.structuredContent.pages, [{ url: 'https://www.example.com/workspace', title: 'Workspace Authorization: [redacted] [redacted]' }]);
    assert.equal(JSON.stringify(listed.structuredContent).includes('title-secret-value'), false);
    const snapshot = await enabled.client.callTool({ name: 'browser_page_snapshot', arguments: { pageUrl: remotePage.url(), selector: 'main', maxChars: 1_000, maxElements: 10 } }) as any;
    assert.equal(snapshot.isError, undefined);
    assert.equal(snapshot.structuredContent.text.includes('abcdefghijklmnop'), false);
    assert.match(snapshot.structuredContent.text, /\[redacted\]/);
    assert.equal(snapshot.structuredContent.elements[1].href, 'https://example.com/path?token=%5Bredacted%5D');
    assert.equal(snapshot.structuredContent.note.includes('untrusted'), true);
    assert.equal((await enabled.client.callTool({ name: 'browser_page_snapshot', arguments: { pageUrl: 'file:///tmp/x' } })).isError, true);
  } finally {
    await Promise.allSettled([enabled.client.close(), enabled.server.close()]);
  }
});

test('recording tools are opt-in and keep paths inside the configured output directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cocos-recording-test-'));
  const browser = new BrowserConnection('http://127.0.0.1:9222');
  const disabledServer = createServer(browser);
  const disabledClient = new Client({ name: 'self-test', version: '1.0.0' });
  const [disabledClientTransport, disabledServerTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([disabledServer.connect(disabledServerTransport), disabledClient.connect(disabledClientTransport)]);
    assert.equal((await disabledClient.listTools()).tools.some(tool => tool.name.includes('recording')), false);
  } finally {
    await Promise.allSettled([disabledClient.close(), disabledServer.close()]);
  }

  const page: any = { url: () => 'http://localhost:3000/' };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRecording: true, recordingDir: root });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tools = (await client.listTools()).tools;
    for (const name of ['cocos_start_recording', 'cocos_stop_recording']) {
      const tool = tools.find(candidate => candidate.name === name);
      assert.ok(tool, name);
      assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    }
    for (const fileName of ['../escape.mp4', '/tmp/escape.mp4', 'video.webm', '']) {
      assert.equal((await client.callTool({ name: 'cocos_start_recording', arguments: { fileName } })).isError, true, fileName);
    }
    assert.equal((await client.callTool({ name: 'cocos_stop_recording', arguments: {} })).isError, true);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
    rmSync(root, { recursive: true, force: true });
  }
});

test('MCP omits runtime mutation tools by default', async () => {
  const browser = new BrowserConnection('http://127.0.0.1:9222');
  const server = createServer(browser);
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name).sort(), [
      'cocos_animation_report',
      'cocos_asset_report',
      'cocos_capture_node',
      'cocos_dynamic_atlas',
      'cocos_explain_click',
      'cocos_explain_layout',
      'cocos_explain_visibility',
      'cocos_find_node',
      'cocos_frame_profile',
      'cocos_get_components',
      'cocos_get_node',
      'cocos_get_node_bounds',
      'cocos_get_properties',
      'cocos_get_selection',
      'cocos_highlight_node',
      'cocos_list_interactables',
      'cocos_list_pages',
      'cocos_listener_report',
      'cocos_observe_changes',
      'cocos_runtime_diagnostics',
      'cocos_runtime_info',
      'cocos_scene_tree',
      'cocos_snapshot_subtree',
      'cocos_wait_for_property',
    ]);
    const highlight = tools.tools.find(tool => tool.name === 'cocos_highlight_node');
    assert.deepEqual(highlight?.annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    assert.deepEqual(tools.tools.find(tool => tool.name === 'cocos_get_selection')?.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    assert.ok(tools.tools.filter(tool => !['cocos_highlight_node', 'cocos_get_selection'].includes(tool.name)).every(tool => tool.annotations?.readOnlyHint === true));
    const invalid = await client.callTool({ name: 'cocos_get_components', arguments: { uuid: 'x', extra: true } });
    assert.equal(invalid.isError, true);
    for (const args of [{ uuid: 'x', path: '/Scene/X' }, { maxDepth: 21 }, { maxNodes: 0 }, { unknown: true }]) assert.equal((await client.callTool({ name: 'cocos_observe_changes', arguments: args })).isError, true);
  } finally {
    await Promise.allSettled([client.close(), server.close(), browser.close()]);
  }
});

test('MCP get_node_bounds reads several targets, reports bad ones per item, and fails on anything else', async t => {
  const seen: string[] = [];
  let broken: Error | undefined;
  let now = Date.now();
  let cost = 0;
  t.mock.method(Date, 'now', () => now);
  const page: any = {
    url: () => 'http://localhost:3000',
    evaluate: async (_fn: unknown, request: any) => {
      seen.push(request.uuid ?? request.path);
      now += cost;
      if (request.action === 'findNode') return { matches: request.path === '/S/Missing' ? [] : request.path === '/S/Twice' ? [{ uuid: 'x' }, { uuid: 'y' }] : [{ uuid: 'by-path' }] };
      if (request.uuid === 'gone') throw new Error('page.evaluate: Error: Node not found\n    at inspectCocos');
      if (request.uuid === 'boom' && broken) throw broken;
      return { version: '3.8.8', uuid: request.uuid, available: true };
    },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any);
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (arguments_: Record<string, unknown>) => client.callTool({ name: 'cocos_get_node_bounds', arguments: arguments_ }) as Promise<any>;
  const bounds = (uuid: string) => ({ version: '3.8.8', uuid, available: true });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const single = await call({ uuid: 'a' });
    assert.deepEqual(single.content, [{ type: 'text', text: JSON.stringify(bounds('a')) }]);
    assert.deepEqual(single.structuredContent, bounds('a'));
    const mixed = await call({ targets: [{ uuid: 'a' }, { path: '/S/Missing' }, { path: '/S/Ok', uuid: '' }, { path: '/S/Twice' }, { uuid: 'gone' }, { uuid: 'b' }] });
    assert.equal(mixed.isError, undefined);
    assert.equal(mixed.structuredContent.failed, 3);
    assert.deepEqual(mixed.structuredContent.results, [
      { i: 0, ...bounds('a') },
      { i: 1, error: { code: 'NODE_NOT_FOUND', message: 'Node not found' } },
      { i: 2, ...bounds('by-path') },
      { i: 3, error: { code: 'AMBIGUOUS_NODE', message: 'Path matches 2 nodes; pass one uuid: x, y' } },
      { i: 4, error: { code: 'NODE_NOT_FOUND', message: 'Node not found' } },
      { i: 5, ...bounds('b') },
    ]);
    assert.doesNotMatch(mixed.content[0].text, /\/S\//);
    const none = await call({ targets: [{ uuid: 'gone' }] });
    assert.deepEqual([none.isError, none.structuredContent.failed], [undefined, 1]);
    seen.length = 0;
    for (const args of [
      { targets: [{ uuid: 'a' }], uuid: 'a' },
      { targets: [{ uuid: 'a' }], path: '/S/Ok' },
      { targets: [] },
      { targets: Array.from({ length: 11 }, () => ({ uuid: 'a' })) },
      { targets: [{ uuid: 'a', extra: 1 }] },
      { targets: [{ uuid: 'a', path: '/S/Ok' }] },
      { targets: [{}] },
      { targets: ['a'] },
      { targets: '' },
      {},
    ]) assert.equal((await call(args)).isError, true, JSON.stringify(args));
    assert.equal(seen.length, 0);
    for (const [error, code] of [
      [new InspectorError('EVALUATE_TIMEOUT', 'late'), 'EVALUATE_TIMEOUT'],
      [new Error('page.evaluate: Error: Active Cocos scene not found'), 'SCENE_NOT_READY'],
      [new Error('Target page has been closed'), 'CDP_UNAVAILABLE'],
    ] as const) {
      broken = error;
      seen.length = 0;
      // The scene wait of runBridge needs a moving clock to give up.
      cost = code === 'SCENE_NOT_READY' ? 10_000 : 0;
      const failed = await call({ targets: [{ uuid: 'boom' }, { uuid: 'later' }] });
      assert.deepEqual([failed.isError, failed.structuredContent.code, failed.structuredContent.results], [true, code, undefined]);
      assert.equal(seen.includes('later'), false);
    }
    // One budget for the whole call, path lookups included: two 30 s reads spend it.
    broken = undefined;
    cost = 30_000;
    seen.length = 0;
    const slow = await call({ targets: [{ path: '/S/Ok' }, { uuid: 'later' }] });
    assert.equal(slow.structuredContent.code, 'EVALUATE_TIMEOUT');
    assert.deepEqual(seen, ['/S/Ok', 'by-path']);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('observe changes reports semantic deltas, added and removed nodes, and removed fields as null', async () => {
  const semanticNode = (uuid: string, name = uuid) => ({ uuid, name, path: `/Scene/${name}`, active: true, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 }, labelText: 'Label', buttonInteractable: true, uiBounds: { x: 0, y: 0, width: 1, height: 1 } });
  let nodes: any[] = [semanticNode('scene', 'Scene'), semanticNode('stable-1'), semanticNode('stable-2')];
  const page: any = { url: () => 'http://localhost:3000', evaluate: async (_fn: unknown, request: any) => ({ version: '3.8.8', documentId: 1, rootUuid: request.uuid ?? 'scene', nodes, nodeCount: nodes.length, truncated: false, truncationReasons: [] }) };
  const browser: any = { page: async () => page, close: async () => {} };
  const server = createServer(browser);
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async () => (await client.callTool({ name: 'cocos_observe_changes', arguments: {} }) as any).structuredContent as any;
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const initial = await call();
    assert.equal(initial.reason, 'BASELINE_MISSING');
    assert.equal((await call()).revision, initial.revision);
    nodes[0] = { uuid: 'scene', name: 'Scene', path: '/Scene/Scene', active: false, position: { x: 2, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 }, scale: { x: 1, y: 1, z: 1 } };
    nodes.push(semanticNode('added'));
    const delta = await call();
    assert.equal(delta.mode, 'delta');
    assert.equal(delta.delta.added[0].uuid, 'added');
    assert.equal(delta.delta.changed[0].changes.labelText, null);
    assert.equal(delta.delta.changed[0].changes.buttonInteractable, null);
    assert.equal(delta.delta.changed[0].changes.uiBounds, null);
    assert.deepEqual(delta.delta.changed[0].changes.position, { x: 2, y: 0, z: 0 });
    assert.equal('uuid' in delta.delta.changed[0].changes, false);
    nodes = nodes.filter(node => node.uuid !== 'added');
    const removed = await call();
    assert.equal(removed.mode, 'delta');
    assert.deepEqual(removed.delta.removed, ['added']);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('observe changes falls back to full for large deltas and isolates scopes', async () => {
  const makeNodes = (suffix: string) => Array.from({ length: 20 }, (_value, index) => ({
    uuid: `node-${index}`,
    name: `Node ${index}${suffix}`,
    path: `/Scene/Node ${index}`,
    active: true,
    position: { x: suffix ? index + 1 : index, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0, w: 1 },
    scale: { x: 1, y: 1, z: 1 },
    labelText: suffix ? `Changed ${index}` : `Label ${index}`,
  }));
  let nodes = makeNodes('');
  const pages: Record<string, any> = Object.fromEntries(['http://localhost:3000/a', 'http://localhost:3000/b'].map((url, index) => [url, {
    url: () => url,
    evaluate: async () => ({ version: '3.8.8', documentId: index + 1, rootUuid: 'scene', nodes, nodeCount: nodes.length, truncated: false, truncationReasons: [] }),
  }]));
  const browser: any = { page: async (url?: string) => pages[url ?? 'http://localhost:3000/a'], close: async () => {} };
  const server = createServer(browser);
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (arguments_: Record<string, unknown>) => (await client.callTool({ name: 'cocos_observe_changes', arguments: arguments_ }) as any).structuredContent as any;
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    assert.equal((await call({ pageUrl: 'http://localhost:3000/a' })).mode, 'full');
    assert.equal((await call({ pageUrl: 'http://localhost:3000/b' })).mode, 'full');
    assert.equal((await call({ pageUrl: 'http://localhost:3000/a' })).mode, 'unchanged');
    assert.equal((await call({ pageUrl: 'http://localhost:3000/a', maxDepth: 1 })).reason, 'BASELINE_MISSING');
    nodes = makeNodes(' changed').map((node, index) => ({ ...node, uuid: `replacement-${index}` }));
    const changed = await call({ pageUrl: 'http://localhost:3000/a' });
    assert.equal(changed.mode, 'full');
    assert.equal(changed.reason, 'DELTA_NOT_SMALLER_THAN_FULL');
    assert.equal((await call({ pageUrl: 'http://localhost:3000/a', reset: true })).reason, 'RESET');
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('observe changes preserves truncation metadata transitions', async () => {
  let nodes: any[] = [{ uuid: 'scene', name: 'Scene' }];
  let truncated = true;
  const page: any = { url: () => 'http://localhost:3000', evaluate: async (_fn: unknown, request: any) => request?.action === 'semanticSnapshot'
    ? { version: '3.8.8', documentId: 1, rootUuid: request.uuid ?? 'scene', nodes, nodeCount: nodes.length, truncated, truncationReasons: truncated ? ['NODE_LIMIT'] : [] }
    : undefined };
  const browser: any = { page: async () => page, close: async () => {} };
  const server = createServer(browser);
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async () => (await client.callTool({ name: 'cocos_observe_changes', arguments: {} }) as any).structuredContent as any;
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    assert.equal((await call()).mode, 'full');
    assert.equal((await call()).mode, 'unchanged');
    truncated = false;
    const changed = await call();
    assert.equal(changed.mode, 'full');
    assert.equal(changed.reason, 'TRUNCATION_CHANGED');
    assert.equal(changed.revision, 2);
    assert.equal(changed.snapshot.truncated, false);
    assert.deepEqual(changed.snapshot.truncationReasons, []);
    assert.equal((await call()).mode, 'unchanged');
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('MCP exposes opted-in node active mutation with strict input', async () => {
  const browser = new BrowserConnection('http://127.0.0.1:9222');
  const server = createServer(browser, { allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tools = await client.listTools();
    for (const name of ['cocos_set_node_active', 'cocos_set_transform', 'cocos_set_property', 'cocos_pause', 'cocos_resume']) {
      assert.deepEqual(tools.tools.find(tool => tool.name === name)?.annotations, {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    for (const name of ['cocos_click_node', 'cocos_drag_node', 'cocos_type_text', 'cocos_press_key']) {
      assert.deepEqual(tools.tools.find(tool => tool.name === name)?.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, name);
    }
    assert.equal(tools.tools.find(tool => tool.name === 'cocos_analyze_batches')?.annotations?.idempotentHint, false);
    assert.deepEqual(tools.tools.find(tool => tool.name === 'cocos_event_trace')?.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    for (const arguments_ of [{ durationMs: 50 }, { durationMs: 10_001 }, { limit: 0 }]) assert.equal((await client.callTool({ name: 'cocos_event_trace', arguments: arguments_ })).isError, true);
    assert.equal((await client.callTool({ name: 'cocos_explain_visibility', arguments: {} })).isError, true, 'target required');
    assert.equal((await client.callTool({ name: 'cocos_frame_profile', arguments: { frames: 1 } })).isError, true);
    assert.equal((await client.callTool({ name: 'cocos_drag_node', arguments: { uuid: 'x', dx: 0, dy: 0 } })).isError, true);
    assert.equal((await client.callTool({ name: 'cocos_type_text', arguments: { uuid: 'x', text: 'x'.repeat(2_001) } })).isError, true);
    for (const key of ['', 'ab', 'F13', 'Ctrl+A', ';']) assert.equal((await client.callTool({ name: 'cocos_press_key', arguments: { key } })).isError, true, key);
    assert.equal(tools.tools.find(tool => tool.name === 'cocos_step_frame')?.annotations?.idempotentHint, false);
    assert.equal(tools.tools.find(tool => tool.name === 'cocos_show_stats')?.annotations?.idempotentHint, true);
    assert.equal(tools.tools.find(tool => tool.name === 'cocos_set_time_scale')?.annotations?.idempotentHint, true);
    assert.equal((await client.callTool({ name: 'cocos_set_time_scale', arguments: { scale: 0 } })).isError, true);
    assert.equal(tools.tools.find(tool => tool.name === 'cocos_emulate_device')?.annotations?.idempotentHint, false);
    const invalid = await client.callTool({ name: 'cocos_set_node_active', arguments: { uuid: 'x', active: true, extra: true } });
    assert.equal(invalid.isError, true);
    for (const args of [{ width: 400 }, { preset: 'iphone-14', width: 400, height: 800 }, { reset: true, preset: 'iphone-14' }, { mobile: true }, { cpuSlowdown: 50 }, { network: '2g' }]) {
      assert.equal((await client.callTool({ name: 'cocos_emulate_device', arguments: args })).isError, true, JSON.stringify(args));
    }
  } finally {
    await Promise.allSettled([client.close(), server.close(), browser.close()]);
  }
});

test('MCP reports partial transforms and rejects truncated paths', async () => {
  const page = { evaluate: async (_fn: unknown, request: { action: string }) => request.action === 'findNode'
    ? { matches: [{ uuid: 'n' }], truncated: true }
    : { partial: true, failed: 'rotation', before: {}, after: {} } };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const partial = await client.callTool({ name: 'cocos_set_transform', arguments: { uuid: 'n', position: { x: 1, y: 2, z: 3 } } });
    assert.equal(partial.isError, true);
    assert.equal((partial.structuredContent as Record<string, unknown>)?.partial, true);
    const truncated = await client.callTool({ name: 'cocos_get_node', arguments: { path: '/Scene/Node' } });
    assert.equal(truncated.isError, true);
    assert.equal((truncated.structuredContent as Record<string, unknown>)?.code, 'AMBIGUOUS_NODE');
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('browser data redaction masks secrets in text, URLs, headers, and bodies', () => {
  // Fake token, assembled at runtime so secret scanners do not flag the fixture.
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'fake-signature-for-tests'].join('.');
  assert.equal(redactText(`login ok ${jwt}`).includes(jwt), false);
  assert.equal(redactText('Authorization: Bearer abcdef1234567890').includes('abcdef1234567890'), false);
  assert.equal(redactText('sent Bearer abcdef1234567890 upstream'), 'sent Bearer [redacted] upstream');
  assert.equal(redactText('token=abc123&mode=guest'), 'token=[redacted]&mode=guest');
  assert.equal(redactText('{"password": "hunter2", "user": "bob"}'), '{"password": "[redacted]", "user": "bob"}');
  assert.equal(redactUrl('http://u:p@127.0.0.1/api?access_token=xyz&page=2'), 'http://127.0.0.1/api?access_token=%5Bredacted%5D&page=2');
  assert.deepEqual(redactHeaders({ Authorization: 'Bearer x', Cookie: 'sid=1', 'X-Api-Key': 'k', 'Content-Type': 'application/json' }), { Authorization: '[redacted]', Cookie: '[redacted]', 'X-Api-Key': '[redacted]', 'Content-Type': 'application/json' });
  assert.equal(redactBody(JSON.stringify({ user: 'bob', password: 'hunter2', profile: { sessionToken: 't', level: 3 } })).body, JSON.stringify({ user: 'bob', password: '[redacted]', profile: { sessionToken: '[redacted]', level: 3 } }));
  assert.equal(redactBody('username=bob&password=hunter2&otp=123456').body, 'username=bob&password=[redacted]&otp=[redacted]');
  assert.equal(redactBody('x'.repeat(30_000)).truncated, true);
  // Words that merely contain "pin" or "otp" are not secrets.
  assert.equal(redactText('shipping=fast&footprint=2'), 'shipping=fast&footprint=2');
});

test('MCP registers browser data tools only with their own flag', async () => {
  for (const [options, expected] of [[{ allowRuntimeMutation: true }, false], [{ allowBrowserData: true }, true]] as const) {
    const browser = new BrowserConnection('http://127.0.0.1:9222');
    const server = createServer(browser, options);
    const client = new Client({ name: 'self-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const names = (await client.listTools()).tools.map(tool => tool.name);
      for (const name of ['cocos_console_messages', 'cocos_network_requests', 'cocos_network_request', 'cocos_storage']) assert.equal(names.includes(name), expected, name);
      assert.equal(names.includes('cocos_call_method'), false, 'method calls need their own flag');
    } finally {
      await Promise.allSettled([client.close(), server.close(), browser.close()]);
    }
  }
});

test('MCP registers cocos_call_method only with --allow-method-call', async () => {
  const browser = new BrowserConnection('http://127.0.0.1:9222');
  const server = createServer(browser, { allowMethodCall: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'cocos_call_method');
    assert.deepEqual(tool?.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
    for (const args of [{ uuid: 'x', method: 'a.b' }, { uuid: 'x', method: 'f', args: Array(21).fill(0) }, { uuid: 'x', method: 'f', extra: 1 }]) {
      assert.equal((await client.callTool({ name: 'cocos_call_method', arguments: args })).isError, true, JSON.stringify(args).slice(0, 80));
    }
  } finally {
    await Promise.allSettled([client.close(), server.close(), browser.close()]);
  }
});

test('method arguments are bounded before recursive validation', async () => {
  let calls = 0;
  const page = { evaluate: async () => { calls++; return { result: 'ok' }; } };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowMethodCall: true });
  const client = new Client({ name: 'method-validation-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const nested = (depth: number): unknown => { let value: unknown = null; for (let i = 1; i < depth; i++) value = [value]; return value; };
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tool = (await client.listTools()).tools.find(item => item.name === 'cocos_call_method')!;
    const schema = tool.inputSchema.properties!.args as any;
    assert.equal(schema.type, 'array');
    assert.equal(schema.maxItems, 20);
    assert.equal(schema.items.anyOf.find((item: any) => item.type === 'array').items.$ref, '#/$defs/methodJsonValue');
    assert.deepEqual((tool.inputSchema as any).$defs.methodJsonValue, schema.items);
    const call = async (args: unknown[]) => client.callTool({ name: 'cocos_call_method', arguments: { uuid: 'n', method: 'm', args } });
    assert.notEqual((await call([nested(10)])).isError, true);
    assert.equal((await call([nested(11)])).isError, true);
    assert.equal((await call([nested(500)])).isError, true);
    const values = Array.from({ length: 10 }, () => Array(99).fill(null));
    assert.notEqual((await call(values)).isError, true);
    assert.equal((await call([...values, null])).isError, true);
    assert.equal((await call([Array(101).fill(null)])).isError, true);
    assert.equal((await call(['x'.repeat(10_001)])).isError, true);
    assert.equal((await call([{ ['x'.repeat(201)]: 1 }])).isError, true);
    assert.equal((await call(Array(21).fill(null))).isError, true);
    assert.equal(calls, 2);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('cocos_call_method accepts large integer arguments such as layer bitmasks', async () => {
  const seen: unknown[] = [];
  const page: any = { url: () => 'http://localhost:3000', evaluate: async (_fn: unknown, request: any) => { seen.push(request.args); return { result: { value: null } }; } };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowMethodCall: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = (args: unknown[]) => client.callTool({ name: 'cocos_call_method', arguments: { uuid: 'x', method: 'setLayer', args } }) as Promise<any>;
    assert.equal((await call([33_554_432])).isError, undefined, 'a layer bitmask is a valid argument');
    assert.equal((await call([-2_147_483_648, 4_294_967_295, 1e15])).isError, undefined);
    assert.deepEqual(seen, [[33_554_432], [-2_147_483_648, 4_294_967_295, 1e15]]);
    // JSON cannot carry NaN or Infinity; 1e999 parses to Infinity and must still be refused.
    assert.equal((await client.callTool({ name: 'cocos_call_method', arguments: { uuid: 'x', method: 'f', args: [Number.POSITIVE_INFINITY] } })).isError, true);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('native connection evaluates self-contained bridge source on the loopback inspector only', async () => {
  const realFetch = globalThis.fetch;
  const evaluated: Array<{ url: string; expression: string }> = [];
  globalThis.fetch = (async (input: string | URL) => {
    assert.equal(String(input), 'http://127.0.0.1:43086/json/list');
    // A target list naming another host must not redirect the socket off loopback.
    return new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://10.0.0.5:43086/abc' }]));
  }) as typeof fetch;
  try {
    assert.throws(() => new NativeConnection('http://10.0.0.5:43086'), /localhost/);
    const native = new NativeConnection('ws://127.0.0.1:43086/', 1_000, async (url, expression) => {
      evaluated.push({ url, expression });
      return { version: '3.8.8' };
    });
    const page = await native.page();
    assert.deepEqual(await runBridge(page, { action: 'runtimeInfo' }), { version: '3.8.8' });
    assert.equal(evaluated[0]!.url, 'ws://127.0.0.1:43086/abc');
    assert.ok(evaluated[0]!.expression.startsWith('(function inspectCocos(') && evaluated[0]!.expression.endsWith('({"action":"runtimeInfo"})'));

    globalThis.fetch = (async () => new Response(JSON.stringify([{ id: 'busy' }]))) as unknown as typeof fetch;
    await assert.rejects(() => runBridge(page, { action: 'runtimeInfo' }), /already has a session/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('bridge accepts the Cocos native location shim but still rejects remote pages', () => withFakeCocos(() => {
  (globalThis as any).location = { href: 'game.js', protocol: '' };
  try {
    assert.equal((inspectCocos({ action: 'runtimeInfo' }) as any).version, '3.8.7');
    (globalThis as any).location = { href: 'https://example.com/', protocol: 'https:' };
    assert.throws(() => inspectCocos({ action: 'runtimeInfo' }), /localhost/);
  } finally {
    delete (globalThis as any).location;
  }
}));

test('MCP in native mode omits tools that need a browser page', async () => {
  const native = new NativeConnection('http://127.0.0.1:43086');
  const server = createServer(native, { allowRuntimeMutation: true, allowBrowserData: true, native: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const name of ['cocos_emulate_device', 'cocos_analyze_batches', 'cocos_highlight_node', 'cocos_get_selection', 'cocos_step_frame']) assert.equal(names.includes(name), false, name);
    for (const name of ['cocos_capture_node', 'cocos_scene_tree', 'cocos_set_node_active', 'cocos_list_interactables', 'cocos_explain_click', 'cocos_explain_visibility', 'cocos_explain_layout', 'cocos_animation_report', 'cocos_frame_profile', 'cocos_event_trace', 'cocos_pause', 'cocos_click_node', 'cocos_drag_node', 'cocos_type_text', 'cocos_press_key', 'cocos_console_messages', 'cocos_network_requests', 'cocos_network_request', 'cocos_storage']) assert.ok(names.includes(name), name);
    assert.equal(names.includes('cocos_start_recording'), false);
  } finally {
    await Promise.allSettled([client.close(), server.close(), native.close()]);
  }
});

test('native console parses Cocos logcat lines by level', () => {
  const output = [
    '--------- beginning of main',
    '  1791369278.871  2386  2426 D Cocos   : 13:54:38 [DEBUG]: JS: hello',
    '  1791369278.872  2386  2426 E Cocos   : 13:54:38 [ERROR]: JS: boom',
    '  1791369278.873  2386  2426 W Cocos   : 13:54:38 [WARN]: JS: careful\r',
    '  1791369278.874  2386  2426 I OtherTag: ignored',
  ].join('\n');
  assert.deepEqual(parseCocosLogcat(output).map(({ type, text }) => [type, text]), [['log', 'JS: hello'], ['error', 'JS: boom'], ['warning', 'JS: careful']]);
});

test('asset report matches native assets whose uuid sits behind an accessor', () => {
  // On native (JSB) builds Asset._uuid is a C++ accessor, so only the cache key names the asset.
  class Texture2D { get _uuid() { return 'tex-1'; } }
  class SpriteFrame { _texture = new Texture2D(); get _uuid() { return 'frame-1'; } }
  const frame = new SpriteFrame();
  const unusedTexture = new Texture2D();
  class Sprite { _spriteFrame = frame; }
  const scene = { name: 'Scene', children: [{ name: 'Logo', children: [], components: [new Sprite()] }], components: [] };
  const previous = (globalThis as any).cc;
  (globalThis as any).cc = {
    ENGINE_VERSION: '3.8.8',
    director: { getScene: () => scene },
    assetManager: { assets: { _map: { 'frame-1': frame, 'tex-1': frame._texture, 'tex-2': unusedTexture } } },
  };
  try {
    const report = inspectCocos({ action: 'assetReport' }) as { assets: Array<{ uuid: string; status: string }>; textureBytes: unknown; unavailableMetrics?: unknown };
    assert.deepEqual(Object.fromEntries(report.assets.map(asset => [asset.uuid, asset.status])), { 'frame-1': 'used', 'tex-1': 'used', 'tex-2': 'unused' });
    assert.equal(report.textureBytes, null, 'native textures expose no byte size');
    assert.deepEqual(report.unavailableMetrics, { textureBytes: 'UNSUPPORTED_PUBLIC_API' });
  } finally {
    (globalThis as any).cc = previous;
  }
});

test('native capture crops a raw screencap into a valid PNG and downsamples to fit the response', () => {
  const screencap = (width: number, height: number, header: number, pixel: (x: number, y: number) => number[]) => {
    const raw = Buffer.alloc(header + width * height * 4);
    raw.writeUInt32LE(width, 0);
    raw.writeUInt32LE(height, 4);
    raw.writeUInt32LE(1, 8);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set(pixel(x, y), header + (y * width + x) * 4);
    return raw;
  };
  const decode = (data: string) => {
    const file = Buffer.from(data, 'base64');
    assert.deepEqual([...file.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const width = file.readUInt32BE(16);
    const height = file.readUInt32BE(20);
    let offset = 8;
    const idat: Buffer[] = [];
    while (offset < file.length) {
      const length = file.readUInt32BE(offset);
      const type = file.toString('ascii', offset + 4, offset + 8);
      const body = file.subarray(offset + 8, offset + 8 + length);
      assert.equal(file.readUInt32BE(offset + 8 + length), crc32(body, crc32(type)), `${type} crc`);
      if (type === 'IDAT') idat.push(body);
      offset += 12 + length;
    }
    return { width, height, rows: inflateSync(Buffer.concat(idat)) };
  };
  // Android 12+ adds a colorspace word, so the header is 16 bytes there and 12 before.
  for (const header of [12, 16]) {
    const raw = screencap(8, 6, header, (x, y) => [x * 10, y * 10, 200, 255]);
    const result = cropPng(raw, { x: 2.4, y: 1, width: 3, height: 2.5 }) as any;
    assert.equal(result.captured, true);
    const { width, height, rows } = decode(result.data);
    assert.deepEqual([width, height, result.width, result.height], [4, 3, 4, 3]);
    // Row 0 starts with filter byte 0, then pixel (2, 1) as RGB.
    assert.deepEqual([...rows.subarray(0, 4)], [0, 20, 10, 200]);
    assert.deepEqual([...rows.subarray(13 * 2 + 1, 13 * 2 + 4)], [20, 30, 200], 'row 2 starts at pixel (2, 3)');
  }
  assert.deepEqual(cropPng(screencap(8, 6, 12, () => [0, 0, 0, 255]), { x: 10, y: 0, width: 4, height: 4 }), { captured: false, reason: 'OUTSIDE_VIEWPORT' });
  const dense = screencap(64, 64, 12, (x, y) => [(x * 37 + y * 11) % 256, (x * 5 + y * 91) % 256, (x * y) % 256, 255]);
  const full = cropPng(dense, { x: 0, y: 0, width: 64, height: 64 }) as any;
  const capped = cropPng(dense, { x: 0, y: 0, width: 64, height: 64 }, 4_000) as any;
  assert.equal(full.scale, undefined);
  assert.ok(capped.scale < 1 && Buffer.byteLength(JSON.stringify({ data: capped.data })) <= 4_000, 'maxBytes forces a smaller image');
  assert.deepEqual(cropPng(Buffer.alloc(4), { x: 0, y: 0, width: 1, height: 1 }), { captured: false, reason: 'SCREENCAP_FAILED' });
  // Random pixels do not compress, so a 1080x1080 crop must downsample to fit the ceiling.
  const noisy = screencap(1080, 1080, 16, () => [Math.random() * 256, Math.random() * 256, Math.random() * 256, 255]);
  const large = cropPng(noisy, { x: 0, y: 0, width: 1080, height: 1080 }) as any;
  assert.equal(large.captured, true);
  assert.ok(large.scale < 1 && fitsImage(large.data));
  assert.equal(decode(large.data).width, Math.ceil(1080 * large.scale));
});

test('native inspector port comes from the latest valid logcat line, or only the expected one on reconnect', () => {
  const line = (port: number) => `D/Cocos: Debugger listening..., visit [ devtools://devtools/bundled/js_app.html?v8only=true&ws=127.0.0.1:${port}/00010002-0003-4004-8005-000600070008 ] in chrome browser to debug!`;
  const logcat = [line(6086), line(43086), line(99999), line(80)].join('\n');
  assert.equal(inspectorPort(logcat), 43086, 'out-of-range ports are ignored');
  assert.equal(inspectorPort(logcat, 6086), 6086);
  assert.equal(inspectorPort(logcat, 40000), undefined, 'a reconnect never switches to a port no line names');
  assert.equal(inspectorPort(''), undefined);
});

test('native network capture records XHR and WebSocket traffic and keeps the game handlers working', async () => {
  // Like the Cocos native binding: addEventListener assigns on*, and the engine calls only the on* property.
  class FakeXhr {
    [key: string]: any;
    status = 0;
    responseType = '';
    responseText = '';
    open() {}
    setRequestHeader() {}
    addEventListener(type: string, listener: () => void) { this[`on${type}`] = listener; }
    getAllResponseHeaders() { return 'Date: Thu, 08 Oct 2026 09:16:11 GMT\r\nSet-Cookie: sid=secret'; }
    send() { this.status = 200; this.responseText = '{"accessToken":"abc","ok":true}'; this.onload?.(); }
  }
  const sent: unknown[] = [];
  const socketArgs: unknown[][] = [];
  class FakeSocket { onmessage: unknown = null; constructor(...args: unknown[]) { socketArgs.push(args); } send(data: unknown) { sent.push(data); } }
  const previous = { XMLHttpRequest: (globalThis as any).XMLHttpRequest, WebSocket: (globalThis as any).WebSocket };
  Object.assign(globalThis, { XMLHttpRequest: FakeXhr, WebSocket: FakeSocket });
  delete (globalThis as any).__cocosWebInspectorNetwork;
  try {
    const page = await new NativeConnection('http://127.0.0.1:43086', 1_000, async (_url, expression) => (0, eval)(expression)).page();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://127.0.0.1:43086/abc' }]))) as unknown as typeof fetch;
    try {
      assert.match((await nativeNetworkRequests(page, {}) as { note: string }).note, /Capture started/);
      const xhr = new (globalThis as any).XMLHttpRequest();
      xhr.open('POST', 'https://api.example.test/login?token=t1');
      xhr.setRequestHeader('Authorization', 'Bearer abcdefghijkl');
      let loaded = 0;
      xhr.onload = () => { loaded++; };
      xhr.send('{"password":"p"}');
      assert.equal(loaded, 1, 'the game onload set before send still runs');
      let received: unknown;
      const socket = new (globalThis as any).WebSocket('wss://api.example.test/ws', [], 'cacert.pem');
      assert.deepEqual(socketArgs, [['wss://api.example.test/ws', [], 'cacert.pem']], 'the CA file reaches the native socket');
      socket.onmessage = (event: { data: unknown }) => { received = event.data; };
      (socket.onmessage as (event: unknown) => void)({ data: 'hello' });
      socket.send('ping');
      assert.equal(received, 'hello', 'the game handler still runs');
      assert.deepEqual(sent, ['ping'], 'the native send still runs');
      const list = await nativeNetworkRequests(page, {}) as { requests: Array<{ id: number; url: string; resourceType: string }> };
      assert.deepEqual(list.requests.map(request => [request.resourceType, request.url]), [['xhr', 'https://api.example.test/login?token=%5Bredacted%5D'], ['websocket', 'wss://api.example.test/ws']]);
      const detail = await nativeNetworkRequest(page, list.requests[0]!.id, true) as any;
      assert.equal(detail.requestHeaders.Authorization, '[redacted]');
      assert.equal(detail.responseHeaders.date, 'Thu, 08 Oct 2026 09:16:11 GMT');
      assert.equal(detail.responseHeaders['set-cookie'], '[redacted]');
      assert.match(detail.responseBody.body, /"accessToken":"\[redacted\]"/);
      assert.equal((globalThis as any).__cocosWebInspectorNetwork.entries[0].requestHeaders.Authorization, '[redacted]', 'game memory never holds the raw credential header');
      const socketDetail = await nativeNetworkRequest(page, list.requests[1]!.id, true) as any;
      assert.deepEqual(socketDetail.frames.map((frame: { direction: string; data: string }) => [frame.direction, frame.data]), [['received', 'hello'], ['sent', 'ping']]);
      // 50 frames of 2,000 three-byte characters plus large bodies exceed the 200 KB ceiling; the oldest frames go first.
      for (let index = 0; index < 60; index++) socket.send('ễ'.repeat(2_000));
      const bounded = await nativeNetworkRequest(page, list.requests[1]!.id, true) as any;
      assert.ok(fitsResponse(bounded));
      assert.equal(bounded.framesDropped, true);
      assert.ok(bounded.frames.length > 0 && bounded.frames.length < 50);
    } finally {
      globalThis.fetch = realFetch;
    }
  } finally {
    Object.assign(globalThis, previous);
    delete (globalThis as any).__cocosWebInspectorNetwork;
  }
});

test('native network get says capture only just started on the first call', async () => {
  const realFetch = globalThis.fetch;
  const previousSocket = (globalThis as any).WebSocket;
  delete (globalThis as any).__cocosWebInspectorNetwork;
  globalThis.fetch = (async () => new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://127.0.0.1:43086/abc' }]))) as unknown as typeof fetch;
  try {
    const page = await new NativeConnection('http://127.0.0.1:43086', 1_000, async (_url, expression) => (0, eval)(expression)).page();
    await assert.rejects(() => nativeNetworkRequest(page, 1, false), { code: 'REQUEST_NOT_FOUND', message: /capture started with this call.*including failed requests.*send traffic, then list again/ });
    await assert.rejects(() => nativeNetworkRequest(page, 1, false), { code: 'REQUEST_NOT_FOUND', message: 'Request 1 not found; list requests again, older entries are dropped' });
  } finally {
    globalThis.fetch = realFetch;
    (globalThis as any).WebSocket = previousSocket;
    delete (globalThis as any).__cocosWebInspectorNetwork;
  }
});

test('native network polls stop at the step and flow budgets and close the hung socket', async () => {
  const real = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, timeout: AbortSignal.timeout, path: process.env.PATH };
  // How many /json/list calls and inspector evaluations answer before the fake game stops answering.
  let lists = Infinity;
  let answers = Infinity;
  let refuse = false;
  let drop = false;
  let sockets: FakeSocket[] = [];
  const limits: number[] = [];
  class FakeSocket {
    closed = false;
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (event: { data: string }) => void;
    constructor() { sockets.push(this); queueMicrotask(() => this.onopen?.()); }
    send() {
      if (answers-- > 0) queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id: 1, result: { result: { value: { installedAt: 0, installedNow: false, entries: [] } } } }) }));
      else if (drop) queueMicrotask(() => this.onerror?.());
    }
    close() { this.closed = true; }
  }
  globalThis.WebSocket = FakeSocket as unknown as typeof WebSocket;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (lists-- > 0) return new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://127.0.0.1:43086/abc' }]));
    if (refuse) throw new Error('connect ECONNREFUSED');
    return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
  }) as typeof fetch;
  AbortSignal.timeout = ms => { limits.push(ms); return real.timeout.call(AbortSignal, ms); };
  // The refused case tries to restore the adb forward; it must not reach a real device.
  process.env.PATH = '';
  // AbortSignal.timeout does not keep the process alive on its own.
  const alive = setInterval(() => {}, 1_000);
  const flow = async (connectionTimeout: number, arguments_: Record<string, unknown>, tool = 'cocos_run_steps') => {
    const server = createServer(new NativeConnection('http://127.0.0.1:43086', connectionTimeout), { allowRuntimeMutation: true, allowBrowserData: true, native: true });
    const client = new Client({ name: 'self-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    sockets = [];
    const started = Date.now();
    try {
      const result = await client.callTool({ name: tool, arguments: arguments_ }) as any;
      return { result, ms: Date.now() - started };
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  };
  const wait = { steps: [{ do: 'wait_network', urlContains: '/spin', timeoutMs: 200 }] };
  const timedOut = 'No request containing "/spin" completed within the timeout';
  try {
    answers = 1;
    const hungSocket = await flow(10_000, wait);
    assert.equal(hungSocket.result.structuredContent.steps[0].reason, timedOut);
    assert.ok(hungSocket.ms < 5_000, `${hungSocket.ms} ms`);
    assert.equal(sockets.length, 2);
    assert.ok(sockets[1]!.closed, 'the hung socket is closed');

    answers = Infinity;
    lists = 1;
    const hungList = await flow(10_000, wait);
    assert.equal(hungList.result.structuredContent.steps[0].reason, timedOut);
    assert.ok(hungList.ms < 5_000, `${hungList.ms} ms`);

    // A real failure near the deadline is not reported as a timeout.
    lists = 1;
    refuse = true;
    assert.match((await flow(10_000, wait)).result.structuredContent.steps[0].reason, /^CDP_UNAVAILABLE: Unable to reach the native inspector.*ECONNREFUSED/);
    lists = Infinity;
    refuse = false;
    answers = 1;
    drop = true;
    assert.equal((await flow(10_000, wait)).result.structuredContent.steps[0].reason, 'CDP_UNAVAILABLE: Native inspector connection failed');
    drop = false;
    // The connection's own limit, shorter than the step budget, stays an error.
    answers = 1;
    assert.equal((await flow(200, { steps: [{ ...wait.steps[0], timeoutMs: 5_000 }] })).result.structuredContent.steps[0].reason, 'CDP_UNAVAILABLE: Native inspector did not answer in time');

    answers = 0;
    const baseline = await flow(10_000, { ...wait, totalTimeoutMs: 1_000 });
    assert.equal(baseline.result.isError, true);
    assert.equal(baseline.result.structuredContent.code, 'CDP_UNAVAILABLE');
    assert.ok(baseline.ms < 5_000, `${baseline.ms} ms`);
    assert.ok(sockets[0]!.closed);
    lists = 0;
    const baselineList = await flow(10_000, { ...wait, totalTimeoutMs: 1_000 });
    assert.equal(baselineList.result.structuredContent.code, 'CDP_UNAVAILABLE');
    assert.ok(baselineList.ms < 5_000, `${baselineList.ms} ms`);
    // Without totalTimeoutMs the first wait_network timeout still bounds the baseline read.
    lists = Infinity;
    const baselineStep = await flow(10_000, wait);
    assert.equal(baselineStep.result.structuredContent.code, 'CDP_UNAVAILABLE');
    assert.ok(baselineStep.ms < 5_000, `${baselineStep.ms} ms`);
    assert.ok(sockets[0]!.closed);

    // Without a budget both limits are the defaults.
    lists = Infinity;
    answers = 0;
    limits.length = 0;
    const unbudgeted = await flow(1_500, {}, 'cocos_network_requests');
    assert.equal(unbudgeted.result.structuredContent.message, 'Native inspector did not answer in time');
    assert.ok(unbudgeted.ms >= 1_400, `${unbudgeted.ms} ms`);
    assert.deepEqual(limits, [10_000]);
  } finally {
    clearInterval(alive);
    globalThis.fetch = real.fetch;
    globalThis.WebSocket = real.WebSocket;
    AbortSignal.timeout = real.timeout;
    process.env.PATH = real.path;
  }
});

test('native adb forward restore stays inside the budget and keeps the connection error', { skip: process.platform === 'win32' && 'the fake adb is a shell script' }, async () => {
  const real = { fetch: globalThis.fetch, path: process.env.PATH };
  const dir = mkdtempSync(join(tmpdir(), 'fake-adb-'));
  const adb = join(dir, 'adb');
  const calls = join(dir, 'calls');
  const fakeAdb = (body: string) => writeFileSync(adb, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  // Baseline /json/list answers, the first poll is refused, and a retry after the restore never answers.
  let lists = 0;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    lists++;
    if (lists === 1) return new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://127.0.0.1:43086/abc' }]));
    if (lists === 2) throw new Error('connect ECONNREFUSED');
    return new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
  }) as typeof fetch;
  // Only the fake adb is reachable, never a real device.
  process.env.PATH = dir;
  // AbortSignal.timeout does not keep the process alive on its own.
  const alive = setInterval(() => {}, 1_000);
  const server = createServer(new NativeConnection('http://127.0.0.1:43086', 10_000, async () => ({ installedAt: 0, installedNow: false, entries: [] })), { allowRuntimeMutation: true, allowBrowserData: true, native: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const wait = async (timeoutMs: number) => {
    lists = 0;
    const started = Date.now();
    const result = await client.callTool({ name: 'cocos_run_steps', arguments: { steps: [{ do: 'wait_network', urlContains: '/spin', timeoutMs }] } }) as any;
    return { reason: result.structuredContent.steps[0].reason as string, ms: Date.now() - started };
  };
  const unreachable = /^CDP_UNAVAILABLE: Unable to reach the native inspector.*ECONNREFUSED/;
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    // exec, so killing the script also closes its pipes.
    fakeAdb('exec /bin/sleep 4');
    const slow = await wait(200);
    assert.match(slow.reason, unreachable);
    assert.ok(slow.ms < 3_000, `${slow.ms} ms`);

    // The restore succeeds, then the retry uses up the rest of the budget.
    fakeAdb(`echo "$1" >> '${calls}'\n[ "$1" = logcat ] && echo 'js_app.html?v8only=true&ws=127.0.0.1:43086/abc'\nexit 0`);
    const spent = await wait(2_000);
    assert.match(spent.reason, unreachable);
    assert.equal(readFileSync(calls, 'utf8'), 'logcat\nforward\n');
    assert.equal(lists, 3);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
    clearInterval(alive);
    globalThis.fetch = real.fetch;
    process.env.PATH = real.path;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('launch tools register only with a launcher and refuse unowned pages', async () => {
  const browser = new BrowserConnection('http://127.0.0.1:9222');
  const names = async (options: Parameters<typeof createServer>[1]) => {
    const server = createServer(browser, options);
    const client = new Client({ name: 'self-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tools = (await client.listTools()).tools.map(tool => tool.name);
    const closed = await client.callTool({ name: 'cocos_close_page', arguments: { pageUrl: 'http://127.0.0.1:7456/' } }).catch(() => undefined);
    await Promise.allSettled([client.close(), server.close()]);
    return { tools, closed: closed as any };
  };
  try {
    assert.equal((await names({})).tools.some(name => name.startsWith('cocos_open_') || name === 'cocos_close_page'), false);
    const launcher = new ChromeLauncher('http://127.0.0.1:9222', browser);
    const withLauncher = await names({ launcher });
    assert.ok(withLauncher.tools.includes('cocos_open_page') && withLauncher.tools.includes('cocos_close_page'));
    assert.equal(withLauncher.closed.isError, true);
    assert.equal(withLauncher.closed.structuredContent.code, 'PAGE_NOT_FOUND');
    assert.throws(() => new ChromeLauncher('http://192.168.1.2:9222', browser));
    await assert.rejects(launcher.open('http://example.com/'), /loopback|local/i);
  } finally {
    await browser.close();
  }
});

test('launcher without an endpoint accepts dynamic ports and the connection can be repointed', async () => {
  const browser = new BrowserConnection('http://127.0.0.1:9222');
  try {
    assert.doesNotThrow(() => new ChromeLauncher(undefined, browser));
    await browser.setEndpoint('http://127.0.0.1:54321');
    await assert.rejects(browser.setEndpoint('http://example.com:9222'));
  } finally {
    await browser.close();
  }
});

test('--log-file appends one masked JSON line per tool call, with outcome and no result data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'call-log-'));
  const file = join(dir, 'calls.jsonl');
  const page: any = { url: () => 'http://localhost:3000', evaluate: async (_fn: unknown, request: any) => { if (request.name === 'boom') throw new Error('Cocos node was destroyed'); return { matches: [] }; } };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { logFile: file });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await client.callTool({ name: 'cocos_find_node', arguments: { name: 'hunter2-secret-token=abcdefgh' } });
    await client.callTool({ name: 'cocos_find_node', arguments: { name: 'boom' } });
    const lines = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].tool, 'cocos_find_node');
    assert.equal(lines[0].ok, true);
    assert.equal(typeof lines[0].ms, 'number');
    assert.equal(lines[1].tool, 'cocos_find_node');
    assert.equal(lines[1].ok, false);
    assert.doesNotMatch(JSON.stringify(lines[0].args), /abcdefgh/);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP cocos_run_steps runs a flow, skips optional nodes, and stops at the first failure', async () => {
  const log: string[] = [];
  let popupChecks = 0;
  const page: any = {
    url: () => 'http://localhost:3000',
    mouse: { move: async () => {}, down: async () => { log.push('down'); }, up: async () => {} },
    evaluate: async (_fn: unknown, request: any) => {
      if (!request) return 0; // navigator.maxTouchPoints
      if (request.action === 'findNode') {
        if (request.path === '/Canvas/Popup') return { matches: ++popupChecks < 3 ? [] : [{ uuid: 'popup', activeInHierarchy: true }] };
        if (request.path === '/Canvas/Close' || request.path === '/Canvas/Play') return { matches: [{ uuid: request.path, activeInHierarchy: true }] };
        return { matches: [] };
      }
      if (request.action === 'nodeInputPoint') return { x: 10, y: 20 };
      throw new Error(`unexpected ${request.action}`);
    },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const run = async (arguments_: Record<string, unknown>) => client.callTool({ name: 'cocos_run_steps', arguments: arguments_ }) as Promise<any>;
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const ok = (await run({ steps: [
      { do: 'wait', path: '/Canvas/Popup', until: 'exists', intervalMs: 50, timeoutMs: 2_000 },
      { do: 'click', path: '/Canvas/Missing', ifPresent: true },
      { do: 'click', path: '/Canvas/Close' },
      { do: 'wait', path: '/Canvas/Missing', until: 'exists', timeoutMs: 100, intervalMs: 50, ifPresent: true },
      { do: 'sleep', ms: 1 },
      { do: 'click', path: '/Canvas/Play' },
    ] })).structuredContent;
    assert.equal(ok.completed, true);
    assert.deepEqual(ok.steps.map((step: any) => [step.ok, step.skipped ?? false]), [[true, false], [true, true], [true, false], [true, true], [true, false], [true, false]]);
    assert.equal(log.length, 2, 'only the two real clicks reached the pointer');
    const failed = (await run({ steps: [{ do: 'click', path: '/Canvas/Missing' }, { do: 'click', path: '/Canvas/Play' }] })).structuredContent;
    assert.equal(failed.completed, false);
    assert.equal(failed.failedAt, 0);
    assert.equal(failed.notRun, 1);
    assert.match(failed.steps[0].reason, /NODE_NOT_FOUND/);
    assert.equal(log.length, 2, 'no step runs after a failure');
    const timedOut = (await run({ steps: [{ do: 'wait', path: '/Canvas/Missing', until: 'exists', timeoutMs: 100, intervalMs: 50 }] })).structuredContent;
    assert.match(timedOut.steps[0].reason, /Timed out waiting until exists/);
    for (const arguments_ of [{ steps: [] }, { steps: Array.from({ length: 21 }, () => ({ do: 'sleep', ms: 1 })) }, { steps: [{ do: 'click' }] }, { steps: [{ do: 'click', uuid: 'a', path: '/b' }] }, { steps: [{ do: 'sleep', ms: 30_001 }] }, { steps: [{ do: 'eval', code: '1' }] }, { steps: [{ do: 'sleep', ms: 1, extra: 1 }] }, { steps: [{ do: 'key', key: 'F13' }] }]) {
      assert.equal((await run(arguments_)).isError, true, JSON.stringify(arguments_));
    }
    const tool = (await client.listTools()).tools.find(candidate => candidate.name === 'cocos_run_steps');
    assert.deepEqual(tool?.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('MCP waits stop at their timeout even when intervalMs is longer', async () => {
  let polls = 0;
  let readyAt = Infinity;
  const page: any = {
    url: () => 'http://localhost:3000',
    evaluate: async (_fn: unknown, request: any) => {
      if (request.action === 'findNode') return { matches: request.path === '/Late' && ++polls >= readyAt ? [{ uuid: 'late', activeInHierarchy: true }] : request.path === '/Label' ? [{ uuid: 'label', activeInHierarchy: true }] : [] };
      if (request.action === 'getProperties') return { properties: { string: ++polls >= readyAt ? 'ready' : 'idle' } };
      throw new Error(`unexpected ${request.action}`);
    },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const timed = async (name: string, arguments_: Record<string, unknown>, ready = Infinity, limit = 1_000) => {
    polls = 0;
    readyAt = ready;
    const started = Date.now();
    const result = (await client.callTool({ name, arguments: arguments_ }) as any).structuredContent;
    const ms = Date.now() - started;
    assert.ok(ms < limit, `${name} took ${ms} ms`);
    return result;
  };
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const property = { path: '/Label', key: 'string', equals: 'ready', timeoutMs: 200, intervalMs: 5_000 };
    assert.equal((await timed('cocos_wait_for_property', property)).matched, false);
    assert.deepEqual(await timed('cocos_wait_for_property', property, 2), { matched: true, key: 'string', value: 'ready', polls: 2 });
    const wait = { steps: [{ do: 'wait', path: '/Late', until: 'exists', timeoutMs: 200, intervalMs: 2_000 }] };
    assert.match((await timed('cocos_run_steps', wait)).steps[0].reason, /Timed out waiting until exists/);
    assert.equal((await timed('cocos_run_steps', wait, 2)).completed, true);
    // totalTimeoutMs ends the wait too.
    const total = { steps: [{ ...wait.steps[0], timeoutMs: 30_000 }], totalTimeoutMs: 1_000 };
    assert.match((await timed('cocos_run_steps', total, Infinity, 1_800)).steps[0].reason, /Timed out waiting until exists/);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('MCP read step and notEquals/matches wait for a turn-based game state', async () => {
  let turn = 'opponent';
  let polls = 0;
  const page: any = {
    url: () => 'http://localhost:3000',
    evaluate: async (_fn: unknown, request: any) => {
      if (request.action === 'findNode') return request.path === '/Missing' ? { matches: [] } : { matches: [{ uuid: request.path, activeInHierarchy: true }] };
      if (request.action === 'getProperties') {
        if (request.uuid === '/Table/Turn' && ++polls >= 3) turn = 'me:15';
        return { properties: { string: request.uuid === '/Table/Turn' ? turn : 'Score 42' } };
      }
      throw new Error(`unexpected ${request.action}`);
    },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (name: string, arguments_: Record<string, unknown>) => client.callTool({ name, arguments: arguments_ }) as Promise<any>;
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const run = (await call('cocos_run_steps', { steps: [
      { do: 'wait_property', path: '/Table/Turn', key: 'string', matches: '^me', timeoutMs: 2_000, intervalMs: 50 },
      { do: 'read', reads: [{ path: '/Table/Turn', key: 'string' }, { path: '/Table/Score', key: 'string' }, { path: '/Missing', key: 'string' }] },
    ] })).structuredContent;
    assert.equal(run.completed, true);
    assert.equal(run.steps[0].value, 'me:15');
    assert.deepEqual(run.steps[1].value.map((item: any) => item.value), ['me:15', 'Score 42', null]);
    assert.match(run.steps[1].value[2].gone, /Node not found/);
    const notEqual = (await call('cocos_wait_for_property', { path: '/Table/Turn', key: 'string', notEquals: 'opponent', timeoutMs: 500, intervalMs: 50 })).structuredContent;
    assert.equal(notEqual.matched, true);
    assert.equal((await call('cocos_wait_for_property', { path: '/Table/Turn', key: 'string', notEquals: 'me:15', timeoutMs: 100, intervalMs: 50 })).structuredContent.matched, false);
    assert.equal((await call('cocos_wait_for_property', { path: '/Missing', key: 'string', notEquals: 'x', timeoutMs: 100, intervalMs: 50 })).structuredContent.matched, false, 'a missing node never differs');
    const failed = (await call('cocos_run_steps', { steps: [{ do: 'wait_property', path: '/Table/Turn', key: 'string', matches: '^nope', timeoutMs: 100, intervalMs: 50 }] })).structuredContent;
    assert.match(failed.steps[0].reason, /not matching \/\^nope\//);
    for (const arguments_ of [{ path: '/a', key: 'k' }, { path: '/a', key: 'k', equals: 1, notEquals: 2 }, { path: '/a', key: 'k', matches: '(' }]) {
      assert.equal((await call('cocos_wait_for_property', arguments_)).isError, true, JSON.stringify(arguments_));
    }
    for (const step of [{ do: 'read', reads: [] }, { do: 'read', reads: [{ key: 'k' }] }, { do: 'wait_property', path: '/a', key: 'k' }]) {
      assert.equal((await call('cocos_run_steps', { steps: [step] })).isError, true, JSON.stringify(step));
    }
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('MCP run_steps assert, repeat, set_property, drag, and screenshot steps', async () => {
  let spins = 0;
  const sets: unknown[] = [];
  const page: any = {
    url: () => 'http://localhost:3000',
    mouse: { move: async () => {}, down: async () => {}, up: async () => {} },
    screenshot: async () => Buffer.from('png'),
    evaluate: async (_fn: unknown, request: any) => {
      if (!request) return 0;
      if (request.action === 'findNode') return { matches: [{ uuid: request.path, activeInHierarchy: true }] };
      if (request.action === 'nodeInputPoint') return { x: 10, y: 20 };
      if (request.action === 'getProperties') return { properties: { string: request.uuid === '/Bet' ? String(spins) : 'Score 42' } };
      if (request.action === 'setProperty') { sets.push(request); return { updated: true }; }
      if (request.action === 'getNodeBounds') return { available: true, visible: true, clippedViewport: { x: 0, y: 0, width: 10, height: 10 } };
      throw new Error(`unexpected ${request.action}`);
    },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const run = async (steps: unknown[]) => (await client.callTool({ name: 'cocos_run_steps', arguments: { steps } }) as any);
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const asserted = (await run([{ do: 'assert', path: '/Score', key: 'string', matches: '^Score' }, { do: 'assert', path: '/Score', key: 'string', equals: 'Score 99' }, { do: 'sleep', ms: 1 }])).structuredContent;
    assert.equal(asserted.failedAt, 1);
    assert.equal(asserted.notRun, 1);
    assert.match(asserted.steps[1].reason, /Assert failed: string is "Score 42", expected "Score 99"/);
    assert.equal(asserted.steps[0].value, 'Score 42');
    const fixed = (await run([{ do: 'repeat', times: 3, steps: [{ do: 'set_property', path: '/Bet', componentUuid: 'c', key: 'string', value: '1' }] }])).structuredContent;
    assert.equal(fixed.completed, true);
    assert.equal(fixed.steps[0].value.iterations, 3);
    assert.equal(sets.length, 3);
    spins = 5;
    const reached = (await run([{ do: 'repeat', times: 5, until: { path: '/Bet', key: 'string', equals: 5 }, steps: [{ do: 'sleep', ms: 1 }] }])).structuredContent;
    assert.equal(reached.steps[0].value.iterations, 0, 'until already true: no iterations');
    spins = 0;
    const missed = (await run([{ do: 'repeat', times: 2, until: { path: '/Bet', key: 'string', equals: 5 }, steps: [{ do: 'sleep', ms: 1 }] }])).structuredContent;
    assert.equal(missed.completed, false);
    assert.match(missed.steps[0].reason, /did not reach the expected value within 2 iterations/);
    const inner = (await run([{ do: 'repeat', times: 2, steps: [{ do: 'assert', path: '/Score', key: 'string', equals: 'nope' }] }])).structuredContent;
    assert.match(inner.steps[0].reason, /repeat 1\/2 step 0 \(assert\): Assert failed/);
    // A result with an image has no structuredContent: its report is the text block.
    const dragged = JSON.parse((await run([{ do: 'drag', path: '/List', dx: 0, dy: -50 }, { do: 'screenshot', path: '/List' }])).content[0].text);
    assert.equal(dragged.completed, true, JSON.stringify(dragged));
    for (const step of [{ do: 'repeat', times: 21, steps: [{ do: 'sleep', ms: 1 }] }, { do: 'repeat', times: 1, steps: [] }, { do: 'repeat', times: 1, steps: [{ do: 'repeat', times: 1, steps: [{ do: 'sleep', ms: 1 }] }] }, { do: 'repeat', times: 1, steps: [{ do: 'screenshot', path: '/a' }] }, { do: 'assert', path: '/a', key: 'k' }, { do: 'drag', path: '/a', dx: 0, dy: 0 }]) {
      assert.equal((await run([step])).isError, true, JSON.stringify(step));
    }
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('MCP screenshots come back as image content blocks, not base64 in text', async () => {
  let shots = 0;
  let empty = false;
  const taken: string[] = [];
  const page: any = {
    url: () => 'http://localhost:3000',
    screenshot: async () => {
      const buffer = Buffer.from(empty ? '' : `distinct-shot-${++shots}`);
      taken.push(buffer.toString('base64'));
      return buffer;
    },
    evaluate: async (_fn: unknown, request: any) => {
      if (!request) return 0;
      if (request.action === 'findNode') return { matches: [{ uuid: request.path, activeInHierarchy: true }] };
      if (request.action === 'getNodeBounds') return request.uuid === 'off'
        ? { available: true, visible: false, reason: 'INACTIVE' }
        : { available: true, visible: true, clippedViewport: { x: 0, y: 0, width: 10, height: 20 } };
      if (request.action === 'getProperties') return { properties: { string: 'Score 42' } };
      throw new Error(`unexpected ${request.action}`);
    },
  };
  const connect = async (native: boolean) => {
    const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true, native });
    const client = new Client({ name: 'self-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { call: async (name: string, args: Record<string, unknown>) => await client.callTool({ name, arguments: args }) as any, close: () => Promise.allSettled([client.close(), server.close()]) };
  };
  const occurrences = (result: unknown, part: string) => JSON.stringify(result).split(part).length - 1;
  const web = await connect(false);
  const native = await connect(true);
  try {
    const single = await web.call('cocos_capture_node', { uuid: 'n' });
    assert.equal('structuredContent' in single, false);
    assert.deepEqual(single.content.map((block: any) => block.type), ['text', 'image']);
    assert.deepEqual(JSON.parse(single.content[0].text), { captured: true, mimeType: 'image/png', width: 10, height: 20 });
    assert.deepEqual(single.content[1], { type: 'image', data: taken[0], mimeType: 'image/png' });
    assert.equal(occurrences(single, taken[0]!), 1);

    const noted = await web.call('cocos_capture_node', { uuid: 'n', path: '/A' });
    assert.deepEqual(noted.content.map((block: any) => block.type), ['text', 'image', 'text']);
    assert.match(noted.content[2].text, /^Note: uuid and path were both given/);

    const before = taken.length;
    const flow = await web.call('cocos_run_steps', { steps: [{ do: 'screenshot', path: '/A' }, { do: 'screenshot', path: '/B' }, { do: 'assert', path: '/Score', key: 'string', equals: 'nope' }] });
    assert.equal('structuredContent' in flow, false);
    assert.equal(flow.isError, undefined);
    assert.deepEqual(flow.content.slice(1), taken.slice(before).map(data => ({ type: 'image', data, mimeType: 'image/png' })));
    const report = JSON.parse(flow.content[0].text);
    assert.equal(report.completed, false);
    assert.equal(report.failedAt, 2);
    assert.deepEqual(report.steps.slice(0, 2).map((step: any) => step.value), [1, 2].map(image => ({ captured: true, mimeType: 'image/png', width: 10, height: 20, image })));
    for (const data of taken.slice(before)) assert.equal(occurrences(flow, data), 1);

    // No image: the result keeps its text and structuredContent, on web and native (native stops before adb here).
    const assertPlain = (result: any) => {
      assert.deepEqual(result.content.map((block: any) => block.type), ['text']);
      // The in-memory transport keeps undefined keys that real JSON transport drops.
      assert.deepEqual(JSON.parse(result.content[0].text), JSON.parse(JSON.stringify(result.structuredContent)));
    };
    const failures: Array<[typeof web, string, string]> = [[web, 'off', 'INACTIVE'], [native, 'off', 'INACTIVE'], [web, 'n', 'EMPTY_CAPTURE']];
    for (const [server, uuid, reason] of failures) {
      empty = reason === 'EMPTY_CAPTURE';
      const capture = await server.call('cocos_capture_node', { uuid });
      assertPlain(capture);
      assert.deepEqual(capture.structuredContent, { captured: false, reason });
      const failed = await server.call('cocos_run_steps', { steps: [{ do: 'screenshot', path: uuid === 'off' ? 'off' : '/A' }, { do: 'sleep', ms: 1 }] });
      assertPlain(failed);
      assert.equal(failed.structuredContent.completed, false);
      assert.equal(failed.structuredContent.notRun, 1);
      assert.equal(failed.structuredContent.steps[0].reason, `Screenshot failed: ${reason}`);
    }
  } finally {
    await web.close();
    await native.close();
  }
});

test('MCP run_steps wait_network ignores earlier requests, matches method and status, and needs browser data', async () => {
  const make = (url: string, method: string, status: number | null, failure?: string) => ({
    url: () => url, method: () => method, resourceType: () => 'xhr',
    existingResponse: () => status === null ? null : { status: () => status },
    failure: () => failure ? { errorText: failure } : null,
    timing: () => ({ responseEnd: 12 }),
  });
  const requests: any[] = [make('http://localhost/api/login', 'POST', 200)];
  let listener: ((request: unknown) => void) | undefined;
  const send = (...added: any[]) => { requests.push(...added); added.forEach(request => listener?.(request)); };
  const page: any = {
    url: () => 'http://localhost:3000',
    on: (event: string, added: (request: unknown) => void) => { if (event === 'request') listener = added; },
    requests: async () => requests,
    mouse: { move: async () => {}, down: async () => { send(make('http://localhost/api/login', 'POST', 500), make('http://localhost/api/play?token=abc', 'GET', 200)); }, up: async () => {} },
    evaluate: async (_fn: unknown, request: any) => {
      if (!request) return 0;
      if (request.action === 'findNode') return { matches: [{ uuid: 'btn', activeInHierarchy: true }] };
      if (request.action === 'nodeInputPoint') return { x: 1, y: 1 };
      throw new Error(`unexpected ${request.action}`);
    },
  };
  const connect = async (flags: Record<string, boolean>) => {
    const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true, ...flags });
    const client = new Client({ name: 'self-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { server, client, run: async (steps: unknown[]) => client.callTool({ name: 'cocos_run_steps', arguments: { steps } }) as Promise<any> };
  };
  const { server, client, run } = await connect({ allowBrowserData: true });
  try {
    const stale = (await run([{ do: 'wait_network', urlContains: '/api/login', timeoutMs: 150, intervalMs: 50 }])).structuredContent;
    assert.equal(stale.completed, false, 'the request made before the flow never counts');
    assert.match(stale.steps[0].reason, /No request containing "\/api\/login" completed/);
    const flow = (await run([
      { do: 'click', path: '/Login' },
      { do: 'wait_network', urlContains: '/api/play', method: 'GET', status: 200, timeoutMs: 1_000, intervalMs: 50 },
    ])).structuredContent;
    assert.equal(flow.completed, true, JSON.stringify(flow));
    assert.equal(flow.steps[1].value.status, 200);
    assert.doesNotMatch(JSON.stringify(flow), /token=abc/, 'secret query values stay masked');
    send(make('http://localhost/api/buy', 'POST', 403), make('http://localhost/api/buy', 'POST', null, 'net::ERR_FAILED'));
    const wrong = (await run([{ do: 'click', path: '/Login' }, { do: 'wait_network', urlContains: '/api/login', status: 200, timeoutMs: 500, intervalMs: 50 }])).structuredContent;
    assert.match(wrong.steps[1].reason, /returned 500, expected 200/);
    const inRepeat = await run([{ do: 'repeat', times: 1, steps: [{ do: 'wait_network', urlContains: 'x' }] }]);
    assert.equal(inRepeat.isError, true, 'wait_network is top level only');
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
  const off = await connect({});
  try {
    const denied = await off.run([{ do: 'wait_network', urlContains: '/api' }]);
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.code, 'BROWSER_DATA_DISABLED');
  } finally {
    await Promise.allSettled([off.client.close(), off.server.close()]);
  }
});

test('network history keeps the last 1000 requests in send order behind one listener', async () => {
  const make = (path: string): any => ({
    url: () => new URL(path, 'http://localhost/').href, method: () => 'GET', resourceType: () => 'fetch',
    existingResponse: () => null, failure: () => null, timing: () => ({ responseEnd: -1 }),
  });
  const fake = (first: Promise<any[]>, address = 'http://localhost:3000/') => {
    const listeners: Array<(request: any) => void> = [];
    const state = { address, later: [] as any[] };
    let calls = 0;
    const page: any = { url: () => state.address, on: (event: string, listener: (request: any) => void) => { if (event === 'request') listeners.push(listener); }, requests: () => calls++ === 0 ? first : Promise.resolve(state.later) };
    return { page, state, listeners, emit: (request: any) => listeners.forEach(listener => listener(request)) };
  };
  const list = async (page: any) => await networkRequests(page, { limit: Number.MAX_SAFE_INTEGER }) as { matched: number; requests: Array<{ id: number; url: string }> };
  const paths = async (page: any) => (await list(page)).requests.map(row => new URL(row.url).pathname.slice(1));

  let seed!: (requests: any[]) => void;
  const { page, state, listeners, emit } = fake(new Promise(resolve => { seed = resolve; }));
  recordRequests(page);
  recordRequests(page);
  assert.equal(listeners.length, 1);
  const earlier = [make('a'), make('b')];
  emit(earlier[1]);
  emit(make('c'));
  seed(earlier);
  assert.deepEqual(await paths(page), ['a', 'b', 'c'], 'seed before live events, without duplicates');
  // Playwright hands out new objects for the same requests once it has collected the old ones.
  state.later = [make('a'), make('b'), make('c')];
  assert.deepEqual(await paths(page), ['a', 'b', 'c'], 'a later read adds no rows');

  const oldest = (await list(page)).requests[0]!.id;
  for (let index = 0; index < 1_000; index++) emit(make(`later${index}`));
  const full = await list(page);
  assert.equal(full.matched, 1_000);
  assert.equal(full.requests[0]!.url, 'http://localhost/later0');
  await assert.rejects(networkRequest(page, oldest, false), { code: 'REQUEST_NOT_FOUND' });

  let lateSeed!: (requests: any[]) => void;
  const busy = fake(new Promise(resolve => { lateSeed = resolve; }));
  recordRequests(busy.page);
  for (let index = 0; index < 999; index++) busy.emit(make(`live${index}`));
  lateSeed([make('a'), make('b')]);
  const merged = await paths(busy.page);
  assert.equal(merged.length, 1_000, 'the seed path is capped too');
  assert.deepEqual([merged[0], merged[1]], ['b', 'live0']);

  const failed = fake(Promise.reject(new Error('page closed')));
  recordRequests(failed.page);
  failed.emit(make('kept'));
  assert.deepEqual(await paths(failed.page), ['kept'], 'a rejected seed is swallowed');

  const remote = fake(Promise.resolve([make('https://example.com/seeded-remote'), make('seeded-local')]), 'https://example.com/account');
  recordRequests(remote.page);
  remote.emit(make('https://example.com/live-remote'));
  remote.emit(make('live-local'));
  assert.deepEqual(await paths(remote.page), ['seeded-local', 'live-local'], 'a remote page records only its loopback requests');
  remote.state.address = 'http://localhost:3000/';
  remote.emit(make('https://example.com/api'));
  assert.deepEqual(await paths(remote.page), ['seeded-local', 'live-local', 'api'], 'filtered when sent, not when listed');

  const local = fake(Promise.resolve([make('https://example.com/seeded-api')]));
  recordRequests(local.page);
  local.emit(make('https://example.com/form-post'));
  assert.deepEqual(await paths(local.page), ['seeded-api', 'form-post'], 'a loopback page keeps remote requests');

  const blank = fake(Promise.resolve([]), 'about:blank');
  recordRequests(blank.page);
  blank.emit(make('https://example.com/popup'));
  blank.emit(make('data:text/plain,x'));
  blank.emit(make('first-navigation'));
  assert.deepEqual(await paths(blank.page), ['first-navigation'], 'a new page keeps its first loopback navigation');
});

test('MCP run_steps assert_no_errors, advance_time, and frame_profile budget', async () => {
  const scales: number[] = [];
  let scale = 1;
  let errors: Array<{ type: string; text: string }> = [{ type: 'error', text: 'old failure before the flow' }];
  let profile: any = { sampled: 60, fps: 58, frameMs: { avg: 17, p50: 16, p95: 20, max: 40 }, drawCalls: { min: 5, avg: 8, max: 12 }, spikes: 0 };
  const page: any = {
    url: () => 'http://localhost:3000',
    consoleMessages: async () => errors.map(error => ({ type: () => error.type, text: () => error.text, location: () => ({ url: '', lineNumber: 0, columnNumber: 0 }) })),
    pageErrors: async () => [],
    evaluate: async (_fn: unknown, request: any) => {
      if (!request) return 0;
      if (request.action === 'timeScale') { if (request.scale !== undefined) { scale = request.scale; scales.push(scale); } return { after: { scale } }; }
      if (request.action === 'frameProfile') return profile;
      throw new Error(`unexpected ${request.action}`);
    },
  };
  const connect = async (flags: Record<string, boolean>) => {
    const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true, ...flags });
    const client = new Client({ name: 'self-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { server, client, run: async (steps: unknown[]) => client.callTool({ name: 'cocos_run_steps', arguments: { steps } }) as Promise<any> };
  };
  const { server, client, run } = await connect({ allowBrowserData: true });
  try {
    const clean = (await run([{ do: 'assert_no_errors' }])).structuredContent;
    assert.equal(clean.completed, true, 'errors from before the flow are not counted');
    const dirty = (await run([{ do: 'sleep', ms: 1 }, { do: 'assert_no_errors' }, { do: 'sleep', ms: 1 }])).structuredContent;
    assert.equal(dirty.completed, true);
    // Between the baseline and the check, the game logs a new error.
    const flow = run([{ do: 'sleep', ms: 100 }, { do: 'assert_no_errors', ignore: 'harmless' }, { do: 'assert_no_errors' }]);
    await new Promise(resolve => setTimeout(resolve, 30));
    errors = [...errors, { type: 'error', text: 'harmless warning text' }, { type: 'error', text: 'Socket closed token=abc123' }];
    const result = (await flow).structuredContent;
    assert.equal(result.failedAt, 1);
    assert.match(result.steps[1].reason, /1 console error\(s\) since the last check: error: Socket closed token=\[redacted\]/);
    assert.doesNotMatch(JSON.stringify(result), /abc123/, 'secrets stay masked everywhere');
    assert.doesNotMatch(result.steps[1].reason, /harmless/, 'ignore filters the assertion');
    const second = (await run([{ do: 'assert_no_errors' }])).structuredContent;
    assert.equal(second.completed, true, 'each flow starts from a fresh baseline');

    const advanced = (await run([{ do: 'advance_time', gameMs: 1_000, scale: 10 }])).structuredContent;
    assert.equal(advanced.completed, true);
    assert.deepEqual(scales, [10, 1], 'scaled up, then restored');
    assert.equal(advanced.steps[0].value.scale, 10);
    assert.ok(advanced.steps[0].ms < 500, 'about gameMs / scale in real time');
    scale = 50;
    scales.length = 0;
    await run([{ do: 'advance_time', gameMs: 200, scale: 10 }]);
    assert.deepEqual(scales, [100, 50], 'capped at 100 and the previous scale restored');

    assert.equal((await run([{ do: 'frame_profile', budget: { minFps: 30, maxP95Ms: 25, maxDrawCalls: 20 } }])).structuredContent.completed, true);
    profile = { ...profile, fps: 22, frameMs: { ...profile.frameMs, p95: 60 }, spikes: 4 };
    const slow = (await run([{ do: 'frame_profile', budget: { minFps: 30, maxP95Ms: 25, maxSpikes: 0 } }])).structuredContent;
    assert.equal(slow.completed, false);
    assert.match(slow.steps[0].reason, /fps 22 below 30; p95 frame ms 60 above 25; spikes 4 above 0/);
    profile = { sampled: 0, reason: 'DIRECTOR_PAUSED' };
    assert.match((await run([{ do: 'frame_profile', budget: { minFps: 30 } }])).structuredContent.steps[0].reason, /no frames sampled: DIRECTOR_PAUSED/);
    const tool = await client.callTool({ name: 'cocos_frame_profile', arguments: { budget: { minFps: 30 } } }) as any;
    assert.equal(tool.structuredContent.budget.passed, false);
    profile = { sampled: 60, fps: 60, frameMs: { avg: 16, p50: 16, p95: 17, max: 18 }, drawCalls: { min: 1, avg: 2, max: 3 }, spikes: 0 };
    assert.equal(((await client.callTool({ name: 'cocos_frame_profile', arguments: { budget: { minFps: 30 } } })) as any).structuredContent.budget.passed, true);
    assert.equal(((await client.callTool({ name: 'cocos_frame_profile', arguments: {} })) as any).structuredContent.budget, undefined);
    for (const step of [{ do: 'frame_profile' }, { do: 'frame_profile', budget: { minFps: 0 } }, { do: 'advance_time', gameMs: 50 }, { do: 'advance_time', gameMs: 1_000, scale: 1 }, { do: 'assert_no_errors', ignore: '(' }, { do: 'repeat', times: 1, steps: [{ do: 'assert_no_errors' }] }]) {
      assert.equal((await run([step])).isError, true, JSON.stringify(step));
    }
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
  const off = await connect({});
  try {
    const denied = await off.run([{ do: 'assert_no_errors' }]);
    assert.equal(denied.structuredContent.code, 'BROWSER_DATA_DISABLED');
  } finally {
    await Promise.allSettled([off.client.close(), off.server.close()]);
  }
});

test('MCP run_steps fails a wait that totalTimeoutMs cuts short', async () => {
  let scale = 1;
  const page: any = {
    url: () => 'http://localhost:3000',
    evaluate: async (_fn: unknown, request: any) => {
      if (!request) return 0;
      if (request.action === 'timeScale') { if (request.scale !== undefined) scale = request.scale; return { after: { scale } }; }
      if (request.action === 'findNode') return { matches: [] };
      if (request.action === 'frameProfile') return { sampled: 5, timedOut: true, fps: 60, frameMs: { avg: 16, p50: 16, p95: 17, max: 18 }, drawCalls: { min: 1, avg: 2, max: 3 }, spikes: 0 };
      throw new Error(`unexpected ${request.action}`);
    },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const run = async (step: unknown, totalTimeoutMs?: number) => ((await client.callTool({ name: 'cocos_run_steps', arguments: { steps: [step], ...(totalTimeoutMs ? { totalTimeoutMs } : {}) } })) as any).structuredContent;
    const popup = { do: 'wait', path: '/Popup', until: 'exists', ifPresent: true };
    const profile = { do: 'frame_profile', budget: { minFps: 30 } };
    const [sleep, short, repeat, advance, wait, optional, cut, whole, own] = await Promise.all([
      run({ do: 'sleep', ms: 5_000 }, 1_000),
      run({ do: 'sleep', ms: 10 }, 1_000),
      run({ do: 'repeat', times: 1, steps: [{ do: 'sleep', ms: 5_000 }] }, 1_000),
      run({ do: 'advance_time', gameMs: 60_000, scale: 2 }, 1_000),
      run(popup, 1_000),
      run({ ...popup, timeoutMs: 100 }),
      run(profile, 1_000),
      run(profile),
      run({ ...profile, timeoutMs: 100 }),
    ]);
    assert.equal(sleep.completed, false);
    assert.match(sleep.steps[0].reason, /^totalTimeoutMs exceeded: slept \d+ of 5000 ms$/);
    assert.equal(short.completed, true);
    assert.equal(repeat.completed, false);
    assert.match(repeat.steps[0].reason, /repeat 1\/1 step 0 \(sleep\): totalTimeoutMs exceeded/);
    assert.equal(advance.completed, false);
    assert.match(advance.steps[0].reason, /^totalTimeoutMs exceeded: /);
    assert.equal(advance.steps[0].value, undefined);
    assert.equal(scale, 1, 'time scale restored after a cut advance_time');
    assert.equal(wait.completed, false);
    assert.match(wait.steps[0].reason, /^Timed out waiting until /);
    assert.equal(optional.completed, true);
    assert.equal(optional.steps[0].skipped, true, 'an optional wait that had its whole window is still skipped');
    assert.equal(cut.completed, false);
    assert.equal(cut.steps[0].reason, 'totalTimeoutMs exceeded: sampled 5 of 120 frames');
    assert.equal(cut.steps[0].value.fps, 60);
    assert.equal(whole.completed, true);
    assert.equal(own.completed, true, "a step's own timeout keeps the budget verdict");
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

test('type step text is never echoed as the step target', async () => {
  const page: any = {
    url: () => 'http://localhost:3000',
    evaluate: async (_fn: unknown, request: any) => { if (request?.action === 'findNode') return { matches: [] }; return 0; },
  };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const result = await client.callTool({ name: 'cocos_run_steps', arguments: { steps: [{ do: 'type', path: '/Login/Password', text: 'hunter2-secret' }] } }) as any;
    assert.doesNotMatch(JSON.stringify(result), /hunter2-secret/);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

// Answers the in-page bridge by action: one node per path, inactive when the path ends in "Off", missing when it ends in "Missing", never clickable.
function evidenceBridge(request: any, extra: Record<string, unknown> = {}) {
  if (request.action in extra) return extra[request.action];
  switch (request.action) {
    case 'findNode': {
      const path = request.path ?? request.uuid?.slice(3);
      return { matches: path.endsWith('Missing') ? [] : [{ uuid: `id:${path}`, path, activeInHierarchy: !path.endsWith('Off') }] };
    }
    case 'getProperties': return { properties: { string: 'idle' } };
    case 'getComponents': return { components: [{ type: 'EditBox' }] };
    case 'nodeInputPoint': return { reason: 'HIDDEN' };
    case 'getNodeBounds': return { available: true, visible: true, clippedViewport: { x: 0, y: 0, width: 10, height: 10 } };
    case 'runtimeInfo': return { scene: { name: 'Lobby' } };
    case 'listInteractables': return { nodes: [{ path: '/Scene/Button' }] };
    case 'explainClick':
    case 'explainVisibility': return { explained: request.action, uuid: request.uuid };
    default: throw new Error(`unexpected ${request.action}`);
  }
}
const viewport = { x: 0, y: 0, width: 100, height: 100 };

async function evidenceFlows(flags: Record<string, boolean>, work: (kit: { page: any; open: (url?: string) => any; request: (url: string, extra?: any) => any; shots: any[]; answers: Record<string, unknown>; during: { run: () => void }; call: (steps: unknown[], args?: Record<string, unknown>) => Promise<any> }) => Promise<void>) {
  const { page, open, request } = socketPage();
  const shots: any[] = [];
  const answers: Record<string, unknown> = {};
  const during = { run: () => {} };
  Object.assign(page, {
    screenshot: async (options: any) => { shots.push(options); return Buffer.from('png-bytes'); },
    evaluate: async (fn: unknown, input: any) => {
      if (!input) return String(fn).includes('maxTouchPoints') ? false : String(fn).includes('scrollX') ? [0, 0] : viewport;
      if (input.action === 'nodeInputPoint') during.run();
      const answer = evidenceBridge(input, answers);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true, ...flags });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = (steps: unknown[], args: Record<string, unknown> = { evidence: true }) => client.callTool({ name: 'cocos_run_steps', arguments: { steps, ...args } }) as Promise<any>;
    await work({ page, open, request, shots, answers, during, call });
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
const flowResult = (result: any) => JSON.parse(result.content[0].text);
const press = (path = '/Scene/Button') => ({ do: 'click', path });

test('run_steps evidence is opt-in, only for failures, and explains the failed node', () => evidenceFlows({}, async ({ call, shots }) => {
  const plain = await call([press()], {});
  assert.deepEqual(Object.keys(plain.structuredContent), ['completed', 'failedAt', 'steps', 'notRun']);
  assert.equal(plain.content.length, 1);
  const off = await call([press()], { evidence: false });
  assert.deepEqual(Object.keys(off.structuredContent), ['completed', 'failedAt', 'steps', 'notRun']);
  const passed = await call([{ do: 'wait', path: '/Scene/Ok', until: 'exists' }]);
  assert.deepEqual([passed.structuredContent.completed, 'evidence' in passed.structuredContent, passed.content.length], [true, false, 1]);
  assert.equal(shots.length, 0);

  const failed = await call([press()]);
  const { evidence, ...rest } = flowResult(failed);
  assert.deepEqual({ ...rest, steps: rest.steps.map((step: any) => ({ ...step, ms: 0 })) }, { ...plain.structuredContent, steps: plain.structuredContent.steps.map((step: any) => ({ ...step, ms: 0 })) });
  assert.equal(failed.structuredContent, undefined);
  assert.deepEqual(failed.content[1], { type: 'image', data: Buffer.from('png-bytes').toString('base64'), mimeType: 'image/png' });
  assert.deepEqual(evidence.screenshot, { captured: true, mimeType: 'image/png', width: 100, height: 100, image: 1 });
  assert.ok(shots[0].timeout > 0 && shots[0].timeout <= 10_000);
  assert.deepEqual(evidence.scene, { scene: { name: 'Lobby' } });
  assert.deepEqual(evidence.interactables, { nodes: [{ path: '/Scene/Button' }] });
  assert.deepEqual(evidence.explanation, { explained: 'explainClick', uuid: 'id:/Scene/Button' });
  assert.deepEqual(evidence.unavailable, ['consoleErrors', 'requests', 'frames'].map(name => `${name}: needs --allow-browser-data`));
  assert.deepEqual([evidence.dropped, 'requests' in evidence, 'frames' in evidence, 'consoleErrors' in rest], [[], false, false, false]);

  const explained = async (...steps: unknown[]) => flowResult(await call(steps)).evidence.explanation;
  const visibility = (path: string) => ({ explained: 'explainVisibility', uuid: `id:${path}` });
  const ok = { do: 'wait', path: '/Scene/Ok', until: 'exists' };
  assert.deepEqual(await explained({ do: 'repeat', times: 2, steps: [ok, press('/Scene/Inner')] }), { explained: 'explainClick', uuid: 'id:/Scene/Inner' });
  assert.deepEqual(await explained({ do: 'repeat', times: 2, steps: [{ do: 'wait', path: '/Scene/RowOff', until: 'active', timeoutMs: 100 }] }), visibility('/Scene/RowOff'));
  // The final until check fails: the sub-steps passed, so the until node is the one to explain.
  assert.deepEqual(await explained({ do: 'repeat', times: 1, until: { path: '/Scene/Score', componentType: 'Label', key: 'string', equals: 'done' }, steps: [ok] }), visibility('/Scene/Score'));
  const exists = { on: 'node', path: '/Scene/Ok', until: 'exists' };
  const inactive = { on: 'node', path: '/Scene/PanelOff', until: 'active' };
  const property = { on: 'property', path: '/Scene/Score', componentType: 'Label', key: 'string', equals: 'done' };
  assert.deepEqual(await explained({ do: 'wait_for', mode: 'all', conditions: [exists, inactive, property], timeoutMs: 100 }), visibility('/Scene/PanelOff'));
  assert.deepEqual(await explained({ do: 'wait_for', mode: 'all', conditions: [exists, property], timeoutMs: 100 }), visibility('/Scene/Score'));
  // A step without a node has nothing to explain, even after one with a node.
  assert.equal(await explained(ok, { do: 'wait_stable', timeoutMs: 100, quietMs: 5_000 }), undefined);
  const missing = flowResult(await call([{ do: 'wait', path: '/Scene/Missing', until: 'exists', timeoutMs: 100 }])).evidence;
  assert.deepEqual([missing.explanation, missing.unavailable.at(-1)], [undefined, 'explanation: Node not found']);
}));

test('run_steps evidence reports failed and pending requests and new frames, and survives failing parts', () => evidenceFlows({ allowBrowserData: true }, async ({ page, open, request, answers, during, call }) => {
  const socket = open();
  socket.receive('before-flow');
  request('http://localhost:3000/old', { status: 500 });
  page.consoleMessages = async () => [{ type: () => 'error', text: () => 'broke', location: () => ({ url: '', lineNumber: 0, columnNumber: 0 }) }];
  during.run = () => {
    request('http://localhost:3000/fine', {});
    request('http://localhost:3000/bad', { status: 502 });
    const hanging = request('http://localhost:3000/hanging', { status: null });
    hanging.timing = () => ({ responseEnd: -1 });
    for (let index = 0; index < 7; index++) socket.receive(`frame-${index} ${'x'.repeat(600)}`);
  };
  const { evidence, consoleErrors } = flowResult(await call([press()]));
  assert.deepEqual(evidence.requests.map((row: any) => [row.url.split('/').at(-1), row.status]), [['bad', 502], ['hanging', null]]);
  assert.deepEqual(evidence.frames.map((frame: any) => [frame.data.slice(0, 7), frame.data.length, frame.direction]), [2, 3, 4, 5, 6].map(index => [`frame-${index}`, 500, 'received']));
  assert.deepEqual(evidence.unavailable, []);
  assert.equal(consoleErrors[0].text, 'broke');

  during.run = () => {};
  answers['listInteractables'] = new Error('page.evaluate: Error: list broke\n    at x');
  page.screenshot = async () => { throw new Error('screenshot broke'); };
  const broken = await call([press()]);
  const partial = broken.structuredContent;
  assert.equal(partial.steps[0].reason, 'HIDDEN');
  assert.deepEqual(partial.evidence.unavailable.sort(), ['interactables: list broke', 'screenshot: screenshot broke']);
  assert.deepEqual([partial.evidence.scene.scene.name, partial.evidence.interactables, partial.evidence.screenshot], ['Lobby', undefined, undefined]);

  // Only evidence needs the request cursor: failing to read it must not fail the flow.
  page.requests = async () => { throw new Error('history broke'); };
  const passing = await call([{ do: 'wait', path: '/Scene/Ok', until: 'exists' }]);
  assert.equal(passing.structuredContent.completed, true, JSON.stringify(passing));
}));

test('run_steps evidence reports a request cursor it could not take', () => evidenceFlows({ allowBrowserData: true }, async ({ page, call }) => {
  page.requests = async () => { throw new Error('history broke'); };
  const result = flowResult(await call([press()]));
  assert.equal(result.steps[0].reason, 'HIDDEN');
  assert.deepEqual(result.evidence.unavailable, ['requests', 'frames'].map(name => `${name}: not read at flow start: history broke`));
}));

test('run_steps evidence never adds past the response ceiling', () => evidenceFlows({ allowBrowserData: true }, async ({ page, open, answers, during, call }) => {
  const ceiling = 200_000 - 4_096;
  const size = (result: any) => Buffer.byteLength(JSON.stringify(result), 'utf8');
  answers['listInteractables'] = { nodes: Array.from({ length: 30 }, () => ({ name: '\u00e9\u5b57'.repeat(600) })) };
  const socket = open();
  during.run = () => { for (let index = 0; index < 5; index++) socket.receive('\u5b57'.repeat(500)); };
  let shotBytes = 20_000;
  page.screenshot = async () => Buffer.alloc(shotBytes);
  const shot = { do: 'screenshot', path: '/Scene/Card' };

  const trimmed = await call([shot, shot, shot, press()]);
  assert.ok(size(trimmed) <= ceiling, String(size(trimmed)));
  const first = flowResult(trimmed).evidence;
  assert.deepEqual(first.dropped, ['frames', 'requests', 'interactables']);
  assert.deepEqual([first.explanation.explained, first.scene.scene.name], ['explainClick', 'Lobby']);
  assert.equal(trimmed.content.filter((block: any) => block.type === 'image').length, 4);

  // Earlier images leave less than 1,000 bytes for the evidence screenshot.
  shotBytes = 30_000;
  const full = await call([shot, shot, shot, shot, press()]);
  assert.ok(size(full) <= ceiling, String(size(full)));
  assert.equal(flowResult(full).evidence.screenshot, undefined);
  assert.equal(flowResult(full).evidence.dropped[0], 'screenshot');
  assert.equal(full.content.filter((block: any) => block.type === 'image').length, 4);

  // Without earlier images the evidence screenshot is capped at 50,000 base64 bytes.
  shotBytes = 60_000;
  page.context = () => ({ newCDPSession: async () => ({ send: async () => ({ data: 'A'.repeat(60_000) }), detach: async () => {} }) });
  const capped = await call([press()]);
  assert.ok(size(capped) <= ceiling);
  assert.deepEqual(flowResult(capped).evidence.unavailable, ['screenshot: RESPONSE_LIMIT']);
}));

test('run_steps evidence never echoes the text of a failed type step', () => evidenceFlows({ allowBrowserData: true }, async ({ page, open, request, answers, call }) => {
  const secret = 'pa ss"word';
  const socket = open();
  // The type step fails after typing, with an error that quotes the text, as a driver error would.
  answers['nodeInputPoint'] = { x: 1, y: 1 };
  answers['selectEditBox'] = true;
  page.mouse = { move: async () => {}, down: async () => {}, up: async () => {} };
  page.keyboard = { insertText: async (text: string) => { throw new Error(`insertText("${text}") failed`); }, press: async () => {} };
  answers['listInteractables'] = { nodes: [{ name: `echo ${secret}` }] };
  answers['explainClick'] = { label: secret };
  page.consoleMessages = async () => [{ type: () => 'error', text: () => `typed ${secret}`, location: () => ({ url: '', lineNumber: 0, columnNumber: 0 }) }];
  const bridge = page.evaluate;
  page.evaluate = async (fn: unknown, input: any) => {
    if (input?.action === 'getComponents') {
      request(`http://localhost:3000/login?q=${encodeURIComponent(secret)}`, { status: 500 });
      socket.send(`say ${secret} and ${JSON.stringify(secret)}`);
    }
    return bridge(fn, input);
  };
  for (const steps of [[{ do: 'type', path: '/Scene/Name', text: secret }], [{ do: 'repeat', times: 1, steps: [{ do: 'type', path: '/Scene/Name', text: secret }] }]]) {
    const result = await call(steps);
    const { evidence, completed, steps: [step] } = flowResult(result);
    assert.equal(completed, false);
    assert.match(step.reason, /insertText\("\[redacted\]"\) failed/);
    assert.deepEqual([evidence.requests.length, evidence.frames.length, evidence.explanation], [1, 1, { label: '[redacted]' }]);
    for (const copy of [secret, encodeURIComponent(secret), 'ss\\"word', 'ss\\\\\\"word']) assert.equal(JSON.stringify(result).includes(copy), false, copy);
  }
}));

// Native evidence with a fake adb: a raw screencap for the screenshot, and input that fails on the typed text.
test('native run_steps evidence captures the screen over adb and skips a silent inspector', { skip: process.platform === 'win32' && 'the fake adb is a shell script' }, async () => {
  const real = { fetch: globalThis.fetch, path: process.env.PATH };
  const dir = mkdtempSync(join(tmpdir(), 'fake-adb-'));
  const raw = Buffer.alloc(12 + 64 * 32 * 4, 200);
  raw.writeUInt32LE(64, 0);
  raw.writeUInt32LE(32, 4);
  raw.writeUInt32LE(1, 8);
  writeFileSync(join(dir, 'screen.gz'), gzipSync(raw));
  writeFileSync(join(dir, 'adb'), `#!/bin/sh\ncase "$*" in *screencap*) exec /bin/cat '${join(dir, 'screen.gz')}';; *dumpsys*) echo CocosEditBoxActivity;; *"input text"*) exit 1;; esac\nexit 0\n`, { mode: 0o755 });
  globalThis.fetch = (async () => new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://127.0.0.1:43086/abc' }]))) as typeof fetch;
  process.env.PATH = dir;
  let hang = false;
  let silent = 0;
  const alive = setInterval(() => {}, 1_000);
  const evaluate = async (_url: string, expression: string, timeout: number) => {
    const action = /"action":"(\w+)"/.exec(expression)?.[1] ?? 'other';
    if (hang && action !== 'findNode') {
      silent++;
      await new Promise(resolve => setTimeout(resolve, timeout));
      throw new BudgetExpired('Native inspector did not answer in time');
    }
    return action === 'nodeInputPoint' ? { x: 1, y: 2 } : action === 'other' ? {} : evidenceBridge({ action, path: /"path":"([^"\\]+)/.exec(expression)?.[1] ?? '/Scene/Name' });
  };
  const server = createServer(new NativeConnection('http://127.0.0.1:43086', 60_000, evaluate), { allowRuntimeMutation: true, native: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const flow = async (step: unknown) => client.callTool({ name: 'cocos_run_steps', arguments: { steps: [step], evidence: true } }) as Promise<any>;
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const typed = await flow({ do: 'type', path: '/Scene/Name', text: 'hunter2-secret' });
    assert.match(flowResult(typed).steps[0].reason, /adb shell failed: exit code 1; check adb devices/);
    assert.equal(JSON.stringify(typed).includes('hunter2'), false);
    assert.deepEqual([flowResult(typed).evidence.screenshot.width, flowResult(typed).evidence.screenshot.height], [64, 32]);

    hang = true;
    const started = Date.now();
    const hung = await flow({ do: 'wait', path: '/Scene/RowOff', until: 'active', timeoutMs: 100 });
    assert.ok(Date.now() - started < 10_000, `${Date.now() - started} ms`);
    assert.equal(silent, 1, 'one inspector timeout skips the remaining reads');
    const { evidence, steps } = flowResult(hung);
    assert.equal(steps[0].ok, false);
    assert.equal(evidence.screenshot.image, 1);
    assert.match(evidence.unavailable.join('|'), /scene: .*\|interactables: skipped after an inspector timeout\|explanation: skipped after an inspector timeout/);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
    clearInterval(alive);
    globalThis.fetch = real.fetch;
    process.env.PATH = real.path;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cocos_run_steps is registered only with runtime mutation', async () => {
  const server = createServer({ page: async () => ({}), close: async () => {} } as any);
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    assert.equal((await client.listTools()).tools.some(tool => tool.name === 'cocos_run_steps'), false);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

// A fake game that the real in-page bridge runs against, so wait_for and wait_stable are exercised end to end over MCP.
async function withSettleGame(flags: Record<string, boolean>, work: (game: any) => Promise<void>) {
  const node = (name: string, components: unknown[] = []) => ({ uuid: `id-${name}`, name, active: true, activeInHierarchy: true, children: [] as any[], components });
  const label = { uuid: 'label-1', __classname__: 'cc.Label', enabled: true, string: 'ready' };
  const scene = node('Scene');
  scene.children.push(node('Score', [label]));
  const tweens = new Map<object, { paused: boolean; actions: any[] }>();
  const state = { scene: scene as any, paused: false };
  const director: any = { getScene: () => state.scene, isPaused: () => state.paused, _loadingScene: '', _systems: [{ actionMgr: { _hashTargets: tweens } }] };
  const previous = (globalThis as any).cc;
  (globalThis as any).cc = { ENGINE_VERSION: '3.8.8', director };
  const requests: any[] = [];
  let listener: ((request: unknown) => void) | undefined;
  const request = (path: string, status: number | null = 200, failure?: string) => {
    const made = {
      status, url: () => `http://localhost${path}`, method: () => 'GET', resourceType: () => 'xhr', isNavigationRequest: () => false,
      existingResponse: () => made.status === null ? null : { status: () => made.status },
      failure: () => failure ? { errorText: failure } : null,
      timing: () => ({ responseEnd: made.status === null ? -1 : 12 }),
    };
    return made;
  };
  const send = (...added: ReturnType<typeof request>[]) => { for (const one of added) { requests.push(one); listener?.(one); } };
  const page: any = { url: () => 'http://localhost:3000', on: (event: string, added: (request: unknown) => void) => { if (event === 'request') listener = added; }, requests: async () => requests, evaluate: async (fn: (request: unknown) => unknown, input: unknown) => fn(input) };
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true, ...flags });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const later = (ms: number, change: () => void) => setTimeout(change, ms);
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const call = async (steps: unknown[]) => client.callTool({ name: 'cocos_run_steps', arguments: { steps } }) as Promise<any>;
    await work({
      scene, label, tweens, state, director, node, request, send, later, call,
      run: async (...steps: unknown[]) => (await call(steps)).structuredContent,
      action: (duration: number, extra: Record<string, unknown> = {}) => ({ _duration: duration, _paused: false, _speed: 1, ...extra }),
    });
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
    (globalThis as any).cc = previous;
  }
}

test('MCP wait_for matches any or all conditions, all in the same poll', () => withSettleGame({ allowBrowserData: true }, async ({ scene, node, later, run, call }) => {
  const score = { on: 'property', path: '/Scene/Score', componentType: 'Label', key: 'string', equals: 'ready' };
  const popup = { on: 'node', path: '/Scene/Popup', until: 'exists' };
  const any = await run({ do: 'wait_for', mode: 'any', conditions: [popup, score], timeoutMs: 500 });
  assert.equal(any.completed, true, JSON.stringify(any));
  assert.deepEqual(any.steps[0].value, { matched: [{ index: 1, value: 'ready' }] });

  later(150, () => scene.children.push(node('Popup')));
  const all = await run({ do: 'wait_for', mode: 'all', conditions: [popup, score], timeoutMs: 2_000 });
  assert.equal(all.completed, true, JSON.stringify(all));
  assert.deepEqual(all.steps[0].value, { matched: [{ index: 0 }, { index: 1, value: 'ready' }] });

  // The two nodes are never active at once, although each is active at some poll.
  const left = node('Left');
  const right = node('Right');
  right.activeInHierarchy = false;
  scene.children.push(left, right);
  const flip = setInterval(() => { left.activeInHierarchy = !left.activeInHierarchy; right.activeInHierarchy = !left.activeInHierarchy; }, 70);
  try {
    const never = await run({ do: 'wait_for', mode: 'all', conditions: [{ on: 'node', path: '/Scene/Left', until: 'active' }, { on: 'node', path: '/Scene/Right', until: 'active' }], timeoutMs: 500, intervalMs: 50 });
    assert.equal(never.completed, false, JSON.stringify(never));
    assert.equal(never.steps[0].value.matched.length, 1);
    assert.equal(never.steps[0].value.missing.length, 1);
  } finally {
    clearInterval(flip);
  }

  // A missing node never matches, not even notEquals.
  const absent = await run({ do: 'wait_for', mode: 'any', conditions: [{ on: 'property', path: '/Scene/Nope', key: 'string', notEquals: 'x' }], timeoutMs: 150 });
  assert.equal(absent.completed, false);
  assert.match(absent.steps[0].reason, /matched \[\], missing \[0\]; last read: Node not found/);

  for (const step of [
    { do: 'wait_for', mode: 'any', conditions: [] },
    { do: 'wait_for', mode: 'any', conditions: Array(6).fill(popup) },
    { do: 'wait_for', mode: 'some', conditions: [popup] },
    { do: 'wait_for', mode: 'any', conditions: [{ ...popup, uuid: 'x' }] },
    { do: 'wait_for', mode: 'any', conditions: [{ ...popup, timeoutMs: 100 }] },
    { do: 'wait_for', mode: 'any', conditions: [{ on: 'property', path: '/Scene/Score', key: 'string' }] },
    { do: 'wait_for', mode: 'any', conditions: [{ on: 'network' }] },
    { do: 'wait_stable', quietMs: 1 },
    { do: 'wait_stable', ignoreUrl: 'x'.repeat(501) },
  ]) assert.equal((await call([step])).isError, true, JSON.stringify(step));
}));

test('MCP wait_for network conditions take one request each and report failed ones', () => withSettleGame({ allowBrowserData: true }, async ({ request, send, later, run }) => {
  const api = (status?: number) => ({ on: 'network', urlContains: '/api', ...(status ? { status } : {}) });
  send(request('/api/old'));
  later(100, () => send(request('/api/one')));
  const short = await run({ do: 'wait_for', mode: 'all', conditions: [api(), api()], timeoutMs: 500 });
  assert.equal(short.completed, false, 'one request cannot satisfy two conditions');
  assert.match(short.steps[0].reason, /matched \[0\], missing \[1\]/);
  assert.match(short.steps[0].value.matched[0].value.url, /\/api\/one$/);

  later(100, () => send(request('/api/a'), request('/api/b')));
  const both = await run({ do: 'wait_for', mode: 'all', conditions: [api(), api()], timeoutMs: 2_000 }, { do: 'wait_network', urlContains: '/api', timeoutMs: 150 });
  assert.equal(both.steps[0].ok, true, JSON.stringify(both));
  assert.notEqual(both.steps[0].value.matched[0].value.id, both.steps[0].value.matched[1].value.id);
  assert.equal(both.failedAt, 1, 'a later wait_network cannot reuse them');

  later(100, () => send(request('/api/denied', 403), request('/api/broken', null, 'net::ERR_FAILED')));
  const bad = await run({ do: 'wait_for', mode: 'all', conditions: [{ on: 'node', path: '/Scene/Score', until: 'exists' }, api(200)], timeoutMs: 500 });
  assert.equal(bad.completed, false);
  assert.match(bad.steps[0].reason, /matched \[0\], missing \[1\]; .*\/api\/denied returned 403, expected 200; .*\/api\/broken failed: net::ERR_FAILED/);
  assert.equal(bad.steps[0].value.failed.length, 2);
  assert.deepEqual(bad.steps[0].value.missing, [1]);
}));

test('MCP wait_for in repeat sets the request baseline, and network conditions need browser data', async () => {
  const waits = { do: 'wait_for', mode: 'any', conditions: [{ on: 'network', urlContains: '/api' }], timeoutMs: 300 };
  const repeat = { do: 'repeat', times: 1, steps: [waits] };
  await withSettleGame({ allowBrowserData: true }, async ({ request, send, later, run }) => {
    send(request('/api/before'));
    const stale = await run(repeat);
    assert.equal(stale.completed, false, 'a request from before the flow never counts');
    assert.match(stale.steps[0].reason, /repeat 1\/1 step 0 \(wait_for\): Timed out/);
    later(100, () => send(request('/api/after')));
    assert.equal((await run(repeat)).completed, true);
  });
  await withSettleGame({}, async ({ call, run }) => {
    for (const step of [waits, repeat]) assert.equal((await call([step])).structuredContent.code, 'BROWSER_DATA_DISABLED');
    assert.equal((await run({ do: 'wait_for', mode: 'any', conditions: [{ on: 'node', path: '/Scene/Score', until: 'exists' }] })).completed, true);
    const stable = await run({ do: 'repeat', times: 1, steps: [{ do: 'wait_stable', quietMs: 100, timeoutMs: 1_000 }] }, { do: 'wait_stable', quietMs: 100 });
    assert.equal(stable.completed, true, JSON.stringify(stable));
    assert.deepEqual(stable.steps[1].value, { checked: ['scene', 'sceneLoading', 'animations', 'tweens'], notChecked: ['network: needs --allow-browser-data'], looping: 0 });
  });
});

test('MCP wait_for does not count an unready scene as gone or hidden', () => withSettleGame({}, async ({ scene, state, later, run }) => {
  state.scene = null;
  const gone = [{ on: 'node', path: '/Scene/Popup', until: 'gone' }];
  const blocked = await run({ do: 'wait_for', mode: 'any', conditions: gone, timeoutMs: 200 });
  assert.equal(blocked.completed, false);
  assert.match(blocked.steps[0].reason, /last read: Active Cocos scene not found/);
  assert.match((await run({ do: 'wait_for', mode: 'any', conditions: [{ ...gone[0], until: 'hidden' }], timeoutMs: 200 })).steps[0].reason, /missing \[0\]/);
  later(150, () => { state.scene = scene; });
  const ready = await run({ do: 'wait_for', mode: 'any', conditions: gone, timeoutMs: 2_000 });
  assert.equal(ready.completed, true, JSON.stringify(ready));
  assert.ok(ready.steps[0].ms >= 100);
}));

test('MCP wait_stable waits out finite tweens and animations but not endless or paused ones', () => withSettleGame({}, async ({ scene, tweens, state, director, node, later, run, action }) => {
  const stable = { do: 'wait_stable', quietMs: 200, timeoutMs: 600 };
  tweens.set({}, { paused: false, actions: [action(Infinity), action(1.5 * Number.MAX_SAFE_INTEGER), action(1, { _paused: true }), action(1, { _speed: 0 })] });
  tweens.set({}, { paused: true, actions: [action(1)] });
  const playing = (extra: Record<string, unknown>) => ({ _isPlaying: true, _isPaused: false, _speed: 1, _repeatCount: 1, ...extra });
  const states: Record<string, unknown> = { loop: playing({ _repeatCount: Infinity }), paused: playing({ _isPaused: true }), still: playing({ _speed: 0 }), stopped: playing({ _isPlaying: false }) };
  scene.children.push(node('Hero', [{ uuid: 'anim', __classname__: 'cc.Animation', _nameToState: states }]));
  const calm = await run(stable);
  assert.equal(calm.completed, true, JSON.stringify(calm));
  assert.equal(calm.steps[0].value.looping, 3);
  assert.deepEqual(calm.steps[0].value.notChecked, ['network: needs --allow-browser-data']);

  const running = { paused: false, actions: [action(1)] };
  tweens.set(scene, running);
  states['attack'] = playing({});
  const busy = await run(stable);
  assert.equal(busy.completed, false);
  assert.match(busy.steps[0].reason, /1 running animation\(s\); 1 running tween\(s\)/);

  // The quiet period starts over after the last busy poll.
  delete states['attack'];
  later(300, () => tweens.delete(scene));
  const settled = await run({ ...stable, timeoutMs: 3_000 });
  assert.equal(settled.completed, true, JSON.stringify(settled));
  assert.ok(settled.steps[0].ms >= 450, `${settled.steps[0].ms} ms`);

  later(100, () => { director._loadingScene = 'Lobby'; });
  later(350, () => { director._loadingScene = ''; });
  assert.ok((await run({ ...stable, timeoutMs: 3_000 })).steps[0].ms >= 500);

  later(150, () => { state.scene = { ...scene, uuid: 'id-next' }; });
  const switched = await run({ ...stable, timeoutMs: 3_000 });
  assert.equal(switched.completed, true);
  assert.ok(switched.steps[0].ms >= 300, `${switched.steps[0].ms} ms`);

  later(100, () => { state.scene = null; });
  const unready = await run(stable);
  assert.match(unready.steps[0].reason, /scene not ready \(Active Cocos scene not found/);

  state.scene = scene;
  state.paused = true;
  const paused = await run({ ...stable, timeoutMs: 20_000 });
  assert.match(paused.steps[0].reason, /director is paused/);
  assert.ok(paused.steps[0].ms < 500);
}));

test('MCP wait_stable counts pending requests, including old ones, unless ignored', () => withSettleGame({ allowBrowserData: true }, async ({ request, send, later, run }) => {
  const hung = request('/poll/long?token=abc', null);
  send(hung, request('/api/done'), request('/api/reset', null, 'net::ERR_FAILED'));
  const stable = { do: 'wait_stable', quietMs: 150, timeoutMs: 500 };
  const blocked = await run(stable);
  assert.equal(blocked.completed, false, 'a request hanging from before the flow still blocks');
  assert.match(blocked.steps[0].reason, /1 pending request\(s\): GET http:\/\/localhost\/poll\/long/);
  assert.doesNotMatch(JSON.stringify(blocked), /abc/);
  const ignored = await run({ ...stable, ignoreUrl: '/poll/' });
  assert.equal(ignored.completed, true, JSON.stringify(ignored));
  assert.ok(ignored.steps[0].value.checked.includes('network'));
  later(200, () => { hung.status = 200; });
  const answered = await run({ ...stable, timeoutMs: 3_000 });
  assert.equal(answered.completed, true, JSON.stringify(answered));
  assert.ok(answered.steps[0].ms >= 300);
}));

test('MCP wait_stable lists what it cannot recognize instead of guessing', () => withSettleGame({}, async ({ scene, tweens, director, node, run }) => {
  const stable = { do: 'wait_stable', quietMs: 100, timeoutMs: 1_000 };
  scene.children.push(node('Odd', [{ uuid: 'anim', __classname__: 'cc.Animation' }]), node('Machine', [{ uuid: 'ctl', __classname__: 'cc.animation.AnimationController' }]));
  tweens.set({}, { paused: false, actions: [{}] });
  delete director._loadingScene;
  const odd = await run(stable);
  assert.equal(odd.completed, true, JSON.stringify(odd));
  assert.deepEqual(odd.steps[0].value.checked, ['scene']);
  assert.deepEqual(odd.steps[0].value.notChecked.map((item: string) => item.split(':')[0]).sort(), ['animations', 'animations', 'network', 'sceneLoading', 'tweens']);

  director._systems = [];
  assert.match((await run(stable)).steps[0].value.notChecked.join('|'), /tween action manager not found/);

  // 2.x: nothing running is recognized; running actions and Animation components are not.
  (globalThis as any).cc.ENGINE_VERSION = '2.4.15';
  const actions: Record<string, unknown> = {};
  director.getActionManager = () => ({ _hashTargets: actions });
  director._loadingScene = '';
  scene.children.length = 0;
  assert.deepEqual((await run(stable)).steps[0].value.checked, ['scene', 'sceneLoading', 'animations', 'tweens']);
  actions['1'] = {};
  scene.children.push(node('Hero', [{ uuid: 'anim', __classname__: 'cc.Animation', _nameToState: {} }]));
  assert.deepEqual((await run(stable)).steps[0].value.checked, ['scene', 'sceneLoading']);
}));

// A page and its sockets as Playwright emits them: request, websocket, and framenavigated are separate events.
function socketPage(address = 'http://localhost:3000/game') {
  const state = { address };
  const mainFrame = { url: () => state.address };
  const page: any = Object.assign(new EventEmitter(), {
    url: () => state.address, mainFrame: () => mainFrame, requests: async () => [], consoleMessages: async () => [], pageErrors: async () => [],
  });
  const open = (url = 'ws://localhost:9000/ws') => {
    const socket: any = Object.assign(new EventEmitter(), { url: () => url });
    page.emit('websocket', socket);
    return Object.assign(socket, {
      send: (payload: string | Buffer) => socket.emit('framesent', { payload }),
      receive: (payload: string | Buffer) => socket.emit('framereceived', { payload }),
    });
  };
  const request = (url: string, extra: { navigation?: boolean; status?: number | null; frame?: () => unknown } = {}) => {
    const made = {
      url: () => url, method: () => 'GET', resourceType: () => extra.navigation ? 'document' : 'fetch', failure: () => null, timing: () => ({ responseEnd: 5 }),
      existingResponse: () => extra.status === null ? null : { status: () => extra.status ?? 200 },
      isNavigationRequest: () => !!extra.navigation, redirectedTo: () => null, frame: extra.frame ?? (() => mainFrame),
    };
    page.emit('request', made);
    return made;
  };
  const navigated = (url: string, frame: unknown = mainFrame) => { state.address = url; page.emit('framenavigated', frame); };
  recordRequests(page);
  return { page, state, open, request, navigated };
}
const rowsOf = async (page: any) => (await networkRequests(page, { limit: Number.MAX_SAFE_INTEGER }) as any).requests as any[];
const detailOf = async (page: any, id: number) => await networkRequest(page, id, true) as any;
const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJib2IifQ.c2lnbmF0dXJlLXZhbHVl';

test('frame redaction covers JSON, prefixed and framed JSON, form data, text, and binary', () => {
  assert.deepEqual(JSON.parse(redactFrame(`{"user":"bob","password":"hunter2","note":"${jwt}"}`)), { user: 'bob', password: '[redacted]', note: '[redacted-jwt]' });
  assert.equal(redactFrame('42["login",{"token":{"v":"nested-secret"}}]'), '42["login",{"token":"[redacted]"}]');
  assert.equal(redactFrame('42/auth,13[{"password":["p4ss"],"n":1}]'), '42/auth,13[{"password":"[redacted]","n":1}]');
  assert.equal(redactFrame('451-["save",{"secret":{"v":"s3"}}]'), '451-["save",{"secret":"[redacted]"}]');
  assert.equal(redactFrame('{"token":{"v":"a1"}}\x1e{"password":{"v":"b2"}}\x1e'), '{"token":"[redacted]"}\x1e{"password":"[redacted]"}\x1e');
  assert.equal(redactFrame('{"token":{"v":"c3"}}\0'), '{"token":"[redacted]"}\0');
  assert.equal(redactFrame('data={"token":{"v":"d4"}}'), 'data={"token":"[redacted]"}');
  for (const [payload, secret] of [
    ['token={"v":"e5"}', 'e5'], ['password: ["e6"]', 'e6'], ['user=bob&password=f7', 'f7'], [`data=${jwt}`, jwt.slice(0, 20)], ['note=hi token=f8', 'f8'],
    ['msg: password=g9', 'g9'], ['error: token: g10', 'g10'], ['connect wss://host/path?token=h11&a=1', 'h11'], ['{"url":"wss://host/?token=h12"}', 'h12'],
    ['authorization: Bearer abcdefgh12345', 'abcdefgh12345'], ['SEND\nauthorization:Bearer abcdefgh999\n\n{"a":1}\0', 'abcdefgh999'], ['{"token":"i13", broken', 'i13'], ['  {"password":"i14"}\n', 'i14'],
  ] as const) assert.equal(redactFrame(payload).includes(secret), false, `${payload} -> ${redactFrame(payload)}`);
  assert.equal(redactFrame('ping 42'), 'ping 42');
  assert.equal(redactFrame(''), '');
  // Malformed percent escapes make form decoding throw: a placeholder, never the raw payload.
  assert.equal(redactFrame('%zz=1&password=raw-secret'), '[unredactable frame]');
  assert.equal(redactFrame(Buffer.from('password=raw')), '[binary 12 bytes]');
  assert.equal(redactFrame(undefined as unknown as string), '[unredactable frame]');
  const huge = `password=${'x'.repeat(1_000_000)}`;
  assert.equal(redactFrame(huge), `[text ${huge.length} chars, too large to redact]`);
});

test('JWT masking takes linear time and masks everything the single-regex form masked', () => {
  const masked = '[redacted-jwt]';
  for (const [text, expected] of [
    [`xxeyJhbGciOi.${'a'.repeat(5)}.${'b'.repeat(5)}`, `xx${masked}`],
    [`host.${jwt}`, `host.${masked}`],
    [`a.b.${jwt}.tail`, `a.b.${masked}.tail`],
    [`${jwt} ${jwt},${jwt}`, `${masked} ${masked},${masked}`],
    [`${jwt}.${jwt}`, `${masked}.${masked}`],
    [`https://host/cb/${jwt}?next=1#${jwt}`, `https://host/cb/${masked}?next=1#${masked}`],
    [`{"a":"${jwt}","b":["${jwt}"]}`, `{"a":"${masked}","b":["${masked}"]}`],
    [`end of sentence ${jwt}.`, `end of sentence ${masked}.`],
    ['eyJab.cdefg.hijkl eyJabcde.fghi.jklmn eyJabcde.fghij', 'eyJab.cdefg.hijkl eyJabcde.fghi.jklmn eyJabcde.fghij'],
  ] as const) assert.equal(redactText(text), expected, text);

  // Differential check against the original quadratic pattern, on short inputs where its cost does not matter.
  const original = /eyJ[\w-]{5,}\.[\w-]{5,}\.[\w-]{5,}/g;
  const pieces = ['eyJ', 'ey', 'J', 'ab', 'abcde', '_', '-', '.', '.', ' ', '/'];
  let seed = 1;
  const random = () => (seed = seed * 48_271 % 2_147_483_647);
  for (let round = 0; round < 20_000; round++) {
    const text = Array.from({ length: random() % 24 }, () => pieces[random() % pieces.length]).join('');
    assert.equal(redactText(text), text.replace(original, masked), JSON.stringify(text));
  }

  for (const hostile of ['eyJ'.repeat(30_000), 'eyJ'.repeat(300_000), `${'eyJ'.repeat(100_000)}.abcde`, 'eyJ.'.repeat(200_000), `${'.'.repeat(500_000)}eyJ`, 'eyJaaaaa.a.'.repeat(80_000)]) {
    const started = Date.now();
    redactText(hostile);
    assert.ok(Date.now() - started < 1_000, `${hostile.slice(0, 20)} x ${hostile.length}: ${Date.now() - started} ms`);
    const framed = Date.now();
    redactFrame(hostile);
    assert.ok(Date.now() - framed < 2_000, `frame ${hostile.slice(0, 20)}: ${Date.now() - framed} ms`);
  }
});

// A JWT and a nested secret that a cut at 2,000 characters would leave unrecognizable.
const straddling = [`${'x '.repeat(985)}${jwt} tail`, `{"pad":"${'x'.repeat(100)}","list":["${'y '.repeat(940)}"],"password":{"v":"straddle-secret-${'z'.repeat(100)}"}}`];
const assertNoStraddle = (data: string[]) => {
  assert.equal(data.length, 2);
  for (const text of data) {
    assert.ok(text.length <= 2_000);
    assert.doesNotMatch(text, /eyJ|straddle-se/);
  }
};

test('web sockets are listed and detailed with redacted frames, redacted before they are cut', async () => {
  const { page, open, request } = socketPage();
  request('http://localhost/first');
  const socket = open('ws://user:pw@localhost:9000/ws?token=url-secret&room=1');
  request('http://localhost/second');
  let rows = await rowsOf(page);
  assert.deepEqual(rows.map(row => row.resourceType), ['fetch', 'websocket', 'fetch'], 'creation order');
  assert.ok(rows[0].id < rows[1].id && rows[1].id < rows[2].id);
  assert.deepEqual(rows[1], { id: rows[1].id, method: 'GET', url: rows[1].url, resourceType: 'websocket', status: null, frames: 0 });
  assert.doesNotMatch(rows[1].url, /url-secret|user:pw/);
  for (const payload of straddling) socket.receive(payload);
  rows = await rowsOf(page);
  assert.deepEqual([rows[1].status, rows[1].frames], [101, 2]);
  const detail = await detailOf(page, rows[1].id);
  assert.equal(detail.url, rows[1].url);
  assert.equal(detail.framesSeen, 2);
  assert.deepEqual(Object.keys(detail.frames[0]), ['direction', 'at', 'data']);
  assert.equal(new Date(detail.frames[0].at).toISOString(), detail.frames[0].at);
  assertNoStraddle(detail.frames.map((frame: any) => frame.data));
  assert.equal('frames' in (await networkRequest(page, rows[1].id, false) as object), false);
  socket.emit('socketerror', "WebSocket connection to 'ws://localhost/ws?token=err-secret' failed: password=err-two " + 'e'.repeat(400));
  socket.emit('close');
  const closed = (await rowsOf(page))[1];
  assert.doesNotMatch(closed.failure, /err-secret|err-two/);
  assert.equal(closed.failure.length, 300);
  assert.equal(typeof closed.durationMs, 'number');
  assert.equal((await detailOf(page, closed.id)).timing.durationMs, closed.durationMs);
  assert.equal((await rowsOf(page)).map(row => row.id).join(), rows.map(row => row.id).join(), 'ids are stable');
  const [recorded] = await recordedSockets(page);
  assert.deepEqual([recorded!.id, recorded!.url, recorded!.framesSeen, recorded!.frames.map(frame => [frame.seq, frame.direction, typeof frame.at])], [closed.id, closed.url, 2, [[1, 'received', 'number'], [2, 'received', 'number']]]);
  recorded!.frames[0]!.data = 'changed';
  assert.notEqual((await recordedSockets(page))[0]!.frames[0]!.data, 'changed', 'callers get copies');
});

test('web socket frames and sockets are capped apart from requests, and large results drop the oldest frames', async () => {
  const { page, open, request } = socketPage();
  const first = open('ws://localhost/first');
  const second = open('ws://localhost/second');
  for (let index = 0; index < 60; index++) first.send(`m${index}`);
  let [kept] = await recordedSockets(page);
  assert.deepEqual([kept!.framesSeen, kept!.frames.length, kept!.frames[0]!.seq, kept!.frames.at(-1)!.seq], [60, 50, 11, 60]);
  for (let index = 0; index < 1_100; index++) request(`http://localhost/r${index}`);
  assert.equal((await recordedSockets(page)).length, 2, 'the request cap never evicts a socket');
  second.emit('close');
  for (let index = 2; index < 50; index++) open(`ws://localhost/s${index}`);
  open('ws://localhost/extra1');
  let urls = (await recordedSockets(page)).map(socket => socket.url);
  assert.equal(urls.length, 50);
  assert.deepEqual([urls.includes('ws://localhost/first'), urls.includes('ws://localhost/second')], [true, false], 'an ended socket goes first');
  open('ws://localhost/extra2');
  urls = (await recordedSockets(page)).map(socket => socket.url);
  assert.deepEqual([urls.length, urls.includes('ws://localhost/first'), urls.at(-1)], [50, false, 'ws://localhost/extra2'], 'else the oldest');

  const large = socketPage();
  const socket = large.open();
  for (let index = 0; index < 50; index++) socket.receive(`${index} ${'\u1ec5 '.repeat(1_000)}`);
  const detail = await detailOf(large.page, (await rowsOf(large.page))[0].id);
  assert.ok(fitsResponse(detail));
  assert.equal(detail.framesDropped, true);
  assert.ok(detail.frames.length > 0 && detail.frames.length < 50);
  assert.match(detail.frames.at(-1).data, /^49 /);
});

test('web sockets end with their document, not on a hash change, and remote pages are not recorded', async () => {
  const game = 'http://localhost:3000/game';
  const { page, state, open, request, navigated } = socketPage(game);
  const ended = async () => (await rowsOf(page)).filter(row => row.resourceType === 'websocket').map(row => row.durationMs !== undefined);
  open();
  navigated(`${game}#lobby`);
  navigated('http://localhost:3000/pushed');
  // A navigation that answers 204, or is still pending, leaves the document; so does a subframe's.
  request('http://localhost:3000/nocontent', { navigation: true, status: 204 });
  navigated('http://localhost:3000/pushed#after');
  navigated('http://localhost:3000/nocontent');
  const subframe = { url: () => 'http://localhost:3000/ad' };
  request('http://localhost:3000/ad', { navigation: true, frame: () => subframe });
  navigated(state.address, subframe);
  request('http://localhost:3000/next', { navigation: true, frame: () => { throw new Error('no frame yet'); } });
  navigated('http://localhost:3000/next');
  assert.deepEqual(await ended(), [false]);
  request(`${game}#top`, { navigation: true });
  navigated(`${game}#top`);
  open();
  assert.deepEqual(await ended(), [true, false], 'a reload ends old sockets only');
  navigated(`${game}#again`);
  assert.deepEqual(await ended(), [true, false], 'the navigation request is used once');
  navigated('chrome-error://chromewebdata/');
  assert.deepEqual(await ended(), [true, true]);
  state.address = 'https://example.com/account';
  open('wss://example.com/private');
  state.address = 'about:blank';
  open('wss://example.com/blank');
  assert.equal((await ended()).length, 2, 'only a loopback page has its sockets recorded');
  state.address = game;
  open('wss://api.example.test/ws');
  assert.equal((await ended()).length, 3, 'a loopback page keeps remote sockets');
});

test('web network waits skip sockets, and documentRequestId ignores them', async () => {
  const { page, open, request } = socketPage();
  request('http://localhost:3000/game', { navigation: true });
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true, allowBrowserData: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    setTimeout(() => { open('ws://localhost/api/live').receive('hi'); }, 50);
    for (const step of [{ do: 'wait_network', urlContains: '/api/live', timeoutMs: 300 }, { do: 'wait_for', mode: 'any', conditions: [{ on: 'network', urlContains: '/api/live' }], timeoutMs: 300 }]) {
      const result = await client.callTool({ name: 'cocos_run_steps', arguments: { steps: [step] } }) as any;
      assert.equal(result.structuredContent.completed, false, JSON.stringify(result.structuredContent));
    }
    const rows = await rowsOf(page);
    assert.equal(rows.filter(row => row.resourceType === 'websocket').length, 1);
    assert.equal(await documentRequestId(page), rows[0].id);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});

// Runs the real in-page capture against a fake native WebSocket, as NativeConnection would evaluate it.
async function withNativeSockets(run: (page: any, open: (url?: string) => any) => Promise<void>, install = true): Promise<void> {
  const previous = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket, XMLHttpRequest: (globalThis as any).XMLHttpRequest };
  delete (globalThis as any).__cocosWebInspectorNetwork;
  Object.assign(globalThis, {
    fetch: async () => new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://127.0.0.1:43086/abc' }])),
    WebSocket: class { send() {} },
    XMLHttpRequest: undefined,
  });
  try {
    const page = await new NativeConnection('http://127.0.0.1:43086', 5_000, async (_url, expression) => (0, eval)(expression)).page();
    if (install) await nativeNetworkRequests(page, {});
    await run(page, (url = 'ws://localhost:9000/ws') => new (globalThis as any).WebSocket(url));
  } finally {
    Object.assign(globalThis, previous);
    delete (globalThis as any).__cocosWebInspectorNetwork;
  }
}

test('native socket frames are redacted before they are cut, kept bounded in game memory, and shaped like web frames', () => withNativeSockets(async (page, open) => {
  const state = (globalThis as any).__cocosWebInspectorNetwork;
  const socket = open();
  for (const payload of straddling) socket.send(payload);
  const rows = (await nativeNetworkRequests(page, {}) as any).requests;
  const detail = await nativeNetworkRequest(page, rows[0].id, true) as any;
  assertNoStraddle(detail.frames.map((frame: any) => frame.data));
  assert.deepEqual(state.entries[0].frames.map((frame: any) => [frame.seq, frame.data.length]), [[1, straddling[0]!.length], [2, straddling[1]!.length]], 'whole frames stay in the ring');

  // Web shows the same keys for the same traffic; only closeCode is native.
  const web = socketPage();
  const webSocket = web.open();
  for (const payload of straddling) webSocket.send(payload);
  const webRow = (await rowsOf(web.page))[0];
  const webDetail = await detailOf(web.page, webRow.id);
  assert.deepEqual({ ...rows[0], id: 0, url: '' }, { ...webRow, id: 0, url: '', status: null });
  assert.deepEqual(webDetail.frames.map((frame: any) => [frame.direction, frame.data]), detail.frames.map((frame: any) => [frame.direction, frame.data]));
  assert.deepEqual(Object.keys(webDetail).filter(key => key !== 'status'), Object.keys(detail).filter(key => key !== 'status'));

  socket.send(`{"password":"${'p'.repeat(100_000)}"}`);
  socket.send(new Uint8Array(7));
  socket.send(new ArrayBuffer(3));
  assert.deepEqual(state.entries[0].frames.slice(2).map((frame: any) => frame.data), ['[text 100015 chars, too large to redact]', '[binary 7 bytes]', '[binary 3 bytes]']);
  assert.equal((await nativeNetworkRequest(page, rows[0].id, true) as any).frames[2].data, '[text 100015 chars, too large to redact]');

  const total = () => state.entries.reduce((sum: number, entry: any) => sum + (entry.frames ?? []).reduce((part: number, frame: any) => part + frame.data.length, 0), 0);
  const other = open();
  for (let index = 0; index < 15; index++) { socket.send('a'.repeat(100_000)); other.send('b'.repeat(100_000)); }
  assert.ok(total() <= 2_000_000 && total() > 1_800_000, String(total()));
  assert.equal(state.frameChars, total());
  assert.deepEqual([state.entries[0].framesSeen, state.entries[1].framesSeen], [20, 15]);
  assert.equal(state.entries[0].frames[0].seq, 11, 'the oldest frames anywhere go first');
  for (let index = 0; index < 60; index++) other.send('c');
  assert.equal(state.frameChars, total(), 'the per-socket cap is counted');

  // Sockets pushed out of the ring stop holding frames.
  for (let index = 0; index < 200; index++) open(`ws://localhost/${index}`);
  socket.send('late');
  assert.equal(state.entries.length, 200);
  assert.equal(state.frameChars, 0);
}));

// cocos_run_steps over MCP for one page; `frames` runs one wait_frame per argument.
async function frameFlows(page: any, flags: Record<string, boolean>, work: (flows: { call: (steps: unknown[]) => Promise<any>; run: (...steps: unknown[]) => Promise<any> }) => Promise<void>) {
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true, ...flags });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const call = (steps: unknown[]) => client.callTool({ name: 'cocos_run_steps', arguments: { steps } }) as Promise<any>;
  try {
    await work({ call, run: async (...steps) => (await call(steps)).structuredContent });
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
const frameStep = (extra: Record<string, unknown> = {}) => ({ do: 'wait_frame', timeoutMs: 400, intervalMs: 50, ...extra });
const soon = (work: () => void, ms = 80) => setTimeout(work, ms);

test('MCP wait_frame takes each new frame once, oldest first, and filters it', async () => {
  const { page, open } = socketPage();
  await frameFlows(page, { allowBrowserData: true }, async ({ call, run }) => {
    const none = await run(frameStep({ timeoutMs: 100 }));
    assert.equal(none.steps[0].reason, 'No WebSocket frame arrived within the timeout; no WebSocket was captured: sockets opened before the server attached are not seen, so reload after connecting (cocos_emulate_device {"reload": true})');
    assert.equal('target' in none.steps[0], false);

    const game = open('ws://localhost/game?token=url-secret');
    const chat = open('ws://localhost/chat');
    game.receive('old');
    const stale = await run(frameStep({ timeoutMs: 100, urlContains: '/game', direction: 'received', textContains: 'old' }));
    assert.equal(stale.completed, false, 'a frame from before the flow never counts');
    assert.equal(stale.steps[0].reason, 'No received WebSocket frame on a URL containing "/game" matching textContains arrived within the timeout');
    assert.equal(stale.steps[0].target, '/game');

    // Oldest first across sockets, each frame once, and a frame one step passed over stays for the next.
    soon(() => chat.receive('first'));
    soon(() => { game.receive('second'); game.receive('third'); }, 100);
    const ordered = await run(frameStep({ textContains: 'third' }), frameStep(), frameStep(), frameStep({ timeoutMs: 100 }));
    assert.deepEqual(ordered.steps.map((step: any) => step.value?.data), ['third', 'first', 'second', undefined], JSON.stringify(ordered));
    assert.equal(ordered.failedAt, 3);
    const value = ordered.steps[1].value;
    assert.deepEqual(Object.keys(value), ['id', 'url', 'direction', 'at', 'data']);
    assert.deepEqual([value.url, value.direction, new Date(value.at).toISOString()], ['ws://localhost/chat', 'received', value.at]);

    soon(() => { game.receive('move 12'); game.send('move 34'); chat.send('move 56'); });
    const filtered = await run(frameStep({ direction: 'sent', urlContains: '/game' }), frameStep({ matches: '^move \\d6$' }), frameStep({ urlContains: '', direction: '', textContains: '', matches: '' }));
    assert.deepEqual(filtered.steps.map((step: any) => step.value?.data), ['move 34', 'move 56', 'move 12'], JSON.stringify(filtered));

    // Only the redacted text is matchable, and a timeout does not echo the filter that probes it.
    soon(() => game.receive('{"password":"hunter2","ok":1}'));
    const secret = await run(frameStep({ textContains: 'hunter2', timeoutMs: 200 }));
    assert.equal(secret.completed, false);
    assert.doesNotMatch(JSON.stringify(secret), /hunter2/);
    soon(() => game.receive('{"password":"hunter2","ok":2}'));
    const redacted = await run(frameStep({ matches: 'hunter|url-secret', timeoutMs: 200 }));
    assert.match(redacted.steps[0].reason, /matching matches arrived/);
    soon(() => game.receive('{"password":"hunter2","ok":3}'));
    const masked = await run(frameStep({ textContains: '"password":"[redacted]"' }));
    assert.equal(masked.steps[0].value.data, '{"password":"[redacted]","ok":3}');
    assert.doesNotMatch(JSON.stringify(masked), /hunter2|url-secret/);
    assert.equal((await run(frameStep({ urlContains: 'url-secret', timeoutMs: 100 }))).completed, false);

    // A socket created during the flow starts from its first frame.
    soon(() => open('ws://localhost/late').receive('hello'));
    assert.equal((await run(frameStep({ urlContains: '/late' }))).steps[0].value.data, 'hello');

    soon(() => game.receive('tick'));
    soon(() => game.receive('tick'), 200);
    const repeated = await run({ do: 'repeat', times: 2, steps: [frameStep({ textContains: 'tick', timeoutMs: 1_000 })] }, frameStep({ textContains: 'tick', timeoutMs: 100 }));
    assert.deepEqual([repeated.steps[0].ok, repeated.steps[0].value.iterations, repeated.failedAt], [true, 2, 1], JSON.stringify(repeated));
    const short = await run({ do: 'repeat', times: 2, steps: [frameStep({ timeoutMs: 100 })] });
    assert.match(short.steps[0].reason, /repeat 1\/2 step 0 \(wait_frame\): No WebSocket frame arrived/);

    for (const step of [
      frameStep({ matches: '(' }), frameStep({ textContains: 'a', matches: 'a' }), frameStep({ direction: 'both' }), frameStep({ text: 'a' }), frameStep({ uuid: 'x' }),
      frameStep({ matches: 'a'.repeat(201) }), frameStep({ textContains: 'a'.repeat(501) }), frameStep({ urlContains: 5 }), frameStep({ timeoutMs: 1 }), frameStep({ intervalMs: 1 }),
    ]) assert.equal((await call([step])).isError, true, JSON.stringify(step));

    // 20 frames of multi-byte text pass the response ceiling: the text goes, the verdicts stay.
    soon(() => { for (let index = 0; index < 20; index++) chat.receive('\u1ec5'.repeat(2_000)); });
    const large = await call(Array.from({ length: 20 }, () => frameStep({ urlContains: '/chat', timeoutMs: 1_000 })));
    assert.equal(large.structuredContent.completed, true);
    assert.ok(fitsResponse(large.structuredContent));
    assert.equal(large.structuredContent.steps[19].value.data, '[dropped: response limit]');
  });
  await frameFlows(page, {}, async ({ call }) => {
    for (const step of [frameStep(), { do: 'repeat', times: 1, steps: [frameStep()] }]) assert.equal((await call([step])).structuredContent.code, 'BROWSER_DATA_DISABLED');
  });
});

test('MCP wait_frame reads native frames newer than the flow, redacted, once each', () => withNativeSockets(async (page, open) => {
  const receive = (socket: any, data: string) => (socket.onmessage as (event: unknown) => void)({ data });
  const game = open('ws://localhost/game?token=url-secret');
  game.onmessage = () => {};
  game.send('old');
  await frameFlows(page, { native: true, allowBrowserData: true }, async ({ run }) => {
    const stale = await run(frameStep({ textContains: 'old', timeoutMs: 100 }));
    assert.equal(stale.completed, false);
    assert.doesNotMatch(stale.steps[0].reason, /no WebSocket was captured/);

    soon(() => { game.send('{"token":"raw-secret","n":1}'); receive(game, 'pong'); });
    const flow = await run(frameStep({ direction: 'received' }), frameStep({ textContains: 'raw-secret', timeoutMs: 100 }));
    assert.equal(flow.steps[0].value.data, 'pong', JSON.stringify(flow));
    assert.equal(flow.failedAt, 1, 'the raw payload is not matchable');

    soon(() => { game.send('{"token":"raw-secret","n":2}'); game.send('b'); });
    const taken = await run(frameStep({ textContains: 'b' }), frameStep({ urlContains: '/game' }), frameStep({ timeoutMs: 100 }));
    assert.deepEqual(taken.steps.slice(0, 2).map((step: any) => step.value?.data), ['b', '{"token":"[redacted]","n":2}'], JSON.stringify(taken));
    assert.equal(taken.failedAt, 2);
    assert.doesNotMatch(JSON.stringify(taken), /raw-secret|url-secret/);

    soon(() => { const late = open('ws://localhost/late'); late.send('hello'); });
    const late = await run({ do: 'repeat', times: 1, steps: [frameStep({ urlContains: '/late' })] });
    assert.equal(late.completed, true, JSON.stringify(late));
  });
}));

test('MCP wait_frame installs native capture before the first step, and needs browser data', () => withNativeSockets(async (page, open) => {
  await frameFlows(page, { native: true, allowBrowserData: true }, async ({ run }) => {
    soon(() => open().send('first'));
    assert.equal((await run(frameStep())).steps[0].value.data, 'first');
  });
  await frameFlows(page, { native: true }, async ({ call }) => {
    assert.equal((await call([frameStep()])).structuredContent.code, 'BROWSER_DATA_DISABLED');
  });
}, false));

test('MCP wait_frame reports a native frame read that outlives its budget as a timeout', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://127.0.0.1:43086/abc' }]))) as unknown as typeof fetch;
  try {
    const page = await new NativeConnection('http://127.0.0.1:43086', 5_000, async (_url, expression) => {
      if (expression.includes('"action":"frames"')) throw new BudgetExpired('Native inspector did not answer in time');
      return { installedAt: 0, installedNow: false, entries: [] };
    }).page();
    await frameFlows(page, { native: true, allowBrowserData: true }, async ({ run }) => {
      // Nothing was read, so it cannot claim that no socket was captured.
      assert.equal((await run(frameStep())).steps[0].reason, 'No WebSocket frame arrived within the timeout');
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

const assertMasked = (payload: string, ...secrets: string[]) => {
  const out = redactFrame(payload);
  for (const secret of secrets) assert.equal(out.includes(secret), false, `${JSON.stringify(payload)} -> ${JSON.stringify(out)}`);
  return out;
};

test('frame redaction masks STOMP passcode and passphrase', () => {
  assertMasked('CONNECT\nlogin:bob\npasscode:hunter2secret\n\n\0', 'hunter2secret');
  assertMasked('{"passcode":"pc-secret","sshPassphrase":{"v":"pp-secret"}}', 'pc-secret', 'pp-secret');
  assertMasked('a["CONNECT\\nlogin:bob\\npasscode:sock-secret\\n\\n\\u0000"]', 'sock-secret');
});

test('frame redaction masks JSON stringified into JSON strings', () => {
  const twice = JSON.stringify({ body: JSON.stringify({ data: JSON.stringify({ token: 'abc123SECRET' }) }) });
  assertMasked(twice, 'abc123SECRET');
  assertMasked(JSON.stringify([JSON.stringify([{ password: { v: 'arr-secret' } }])]), 'arr-secret');
  assert.doesNotMatch(redactBody(twice).body, /abc123SECRET/);
  let deep = '{"token":{"v":"deep-secret"}}';
  for (let index = 0; index < 8; index++) deep = JSON.stringify({ a: deep });
  assertMasked(deep, 'deep-secret');
  let nested: unknown = JSON.stringify({ token: 'bottom-secret' });
  for (let index = 0; index < 20; index++) nested = [nested];
  assertMasked(JSON.stringify(nested), 'bottom-secret');
  assert.equal(redactFrame('{"note":"[not json]","list":"{}"}'), '{"note":"[not json]","list":"{}"}');
});

test('frame redaction masks whole values that are not plain JSON', () => {
  assertMasked('a["{\\"password\\":\\"p&amp;ss w,rd\\"}"]', 'ss w', 'w,rd');
  assert.equal(redactFrame('{"token":{"v":"AAASECRET"}}\n{"a":1}'), '{"token":"[redacted]"}\n{"a":1}');
  assert.equal(redactFrame('{"a":1}\r\n42["x",{"secret":["S9"]}]'), '{"a":1}\n42["x",{"secret":"[redacted]"}]');
  assert.equal(redactFrame('SEND\ndestination:/q\n\n{"token":{"v":"S3"}}\0'), 'SEND\ndestination:/q\n\n{"token":"[redacted]"}\0');
  assert.equal(redactFrame('CONNECT\npasscode:S4\n\n{"token":{"v":"S5"}}\0'), 'CONNECT\npasscode:[redacted]\n\n{"token":"[redacted]"}\0');
  assert.equal(redactFrame('GET\nAuthorization: Token abcdefSECRET\nCookie: a=1; b=SECRETB\nhost:x'), 'GET\nAuthorization: [redacted]\nCookie: [redacted]\nhost:x');
  assert.equal(redactFrame('password="p&ss w,rd" x'), 'password="[redacted]" x');
  assert.equal(redactFrame("secret: 'a \\' b;c' tail"), "secret: [redacted]");
  assert.equal(redactFrame("x secret='a \\' b;c' tail"), "x secret='[redacted]' tail");
  for (const [payload, ...secrets] of [
    ['x password="no closing, quote&here', 'closing', 'here'],
    ['{"password":"p&ss w,rd","n":', 'ss w', 'w,rd'],
    ['{"token":{"v":"S1"}}{"a":1}', 'S1'],
    ['{"tokens":["S2"', 'S2'],
    ['{"token": {"v":"S6"', 'S6'],
    ['{\n  "token": {\n    "v": "S7"\n  }\n}\n{"a":1}', 'S7'],
    ['{\n  "password":\n  "S8"\n', 'S8'],
    ['password=\nS10 more', 'S10', 'more'],
    ['a["{\\"token\\":{\\"v\\":\\"S11\\"}', 'S11'],
    ['a["{\\"password\\":\\"p ss-S12\\"}', 'ss-S12'],
    ['a["MESSAGE\\n\\n{\\"token\\":{\\"v\\":\\"S13\\"}}\\u0000"]', 'S13'],
    ['data={"token":{"v":"S14"}}&a=1', 'S14'],
    ['password="a b" {"ok":1}', 'a b'],
    ["password => 'S18 S19'", 'S18', 'S19'],
    ['password="a b-S15&q=S16" x', 'b-S15', 'S16'],
    ['a=1&password=two words S17', 'words', 'S17'],
  ] as const) assertMasked(payload, ...secrets);
  assert.equal(redactBody('{"token":{"v":"x"}}\n{"a":1}').body.includes('{"a":1}'), true, 'HTTP bodies are not split into lines');

  for (const hostile of [
    `a${'\\'.repeat(999_990)}`, `password${'\\'.repeat(999_990)}`, `password="${'\\"'.repeat(499_000)}`, 'password="x" '.repeat(70_000), `password${' '.repeat(999_990)}x`,
    'a '.repeat(499_000), 'a-'.repeat(499_000), 'password='.repeat(111_000), `token:${'['.repeat(999_990)}`, `x token${'{'.repeat(999_990)}`, '"'.repeat(999_990), 'a=1&'.repeat(249_000),
    JSON.stringify({ a: 'x\n'.repeat(300_000) }),
  ]) {
    const started = Date.now();
    redactFrame(hostile);
    assert.ok(Date.now() - started < 2_000, `${JSON.stringify(hostile.slice(0, 20))} x ${hostile.length}: ${Date.now() - started} ms`);
  }
});

test('a redacted frame does not keep the whole payload alive', () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc') as () => void;
  gc();
  const before = process.memoryUsage().heapUsed;
  const kept = Array.from({ length: 60 }, (_, index) => redactFrame(`${index} ${'x '.repeat(475_000)}`));
  gc();
  const grown = process.memoryUsage().heapUsed - before;
  assert.equal(kept.at(-1)!.length, 2_000);
  assert.ok(grown < 15_000_000, `${grown} bytes retained by ${kept.length} frames`);
});

test('frame redaction is bounded for frames with very many parts or lines', () => {
  for (const [payload, expected] of [
    ['\x1e'.repeat(1_000_000), '\x1e'.repeat(2_000)],
    ['\n'.repeat(1_000_000), '\n'.repeat(2_000)],
    ['{\x1e'.repeat(499_000), '[text 998000 chars, too many messages to redact]'],
    ['password=S\n'.repeat(1_001), '[text 11011 chars, too many messages to redact]'],
    [`${'x\n'.repeat(600)}\x1e`.repeat(2), '[text 2402 chars, too many messages to redact]'],
  ] as const) {
    const started = Date.now();
    assert.equal(redactFrame(payload), expected);
    assert.ok(Date.now() - started < 1_000, `${JSON.stringify(payload.slice(0, 10))}: ${Date.now() - started} ms`);
  }
  for (const hostile of ['\n\x1e'.repeat(499_000), '\0\x1e'.repeat(499_000)]) {
    const started = Date.now();
    redactFrame(hostile);
    assert.ok(Date.now() - started < 1_000, `${Date.now() - started} ms`);
  }
  assert.equal(redactFrame(`{"a":1}\x1e`.repeat(1_000)).startsWith('{"a":1}'), true, '1,000 messages are still read');
  const pretty = JSON.stringify({ rows: Array.from({ length: 1_500 }, (_, index) => index) }, null, 1);
  assert.equal(redactFrame(pretty).startsWith('{"rows":[0,1,'), true, 'lines of one JSON document are not messages');
});

test('native frames from a hook of an older server get a seq and hide cut payloads', () => withNativeSockets(async page => {
  // The ring as the 2.8.2 hook leaves it: no seq, and data cut to 2,000 characters before any redaction.
  const cut = `{"token":{"v":"old-secret${'x'.repeat(2_000)}`.slice(0, 2_000);
  const frames = [{ direction: 'received', at: 1, data: cut }, { direction: 'sent', at: 2, data: 'ping' }];
  (globalThis as any).__cocosWebInspectorNetwork = { entries: [{ id: 1, kind: 'websocket', method: 'GET', url: 'ws://localhost/ws', startedAt: 1, framesSeen: 7, frames }], nextId: 2, installedAt: 1 };
  const placeholder = '[cut by an older server version; restart the game]';
  const [socket] = await nativeSocketFrames(page, new Map());
  assert.deepEqual(socket!.frames.map(frame => [frame.seq, frame.data]), [[6, placeholder], [7, 'ping']]);
  assert.deepEqual((await nativeSocketFrames(page, new Map([[1, 6]])))[0]!.frames.map(frame => frame.seq), [7]);
  const detail = await nativeNetworkRequest(page, 1, true) as any;
  assert.deepEqual(detail.frames.map((frame: any) => frame.data), [placeholder, 'ping']);
  assert.equal(frames[0]!.data, cut, 'the ring is not rewritten');
}, false));

test('a failed adb text input never puts the typed text in the error', { skip: process.platform === 'win32' && 'the fake adb is a shell script' }, async () => {
  const real = { fetch: globalThis.fetch, path: process.env.PATH };
  const dir = mkdtempSync(join(tmpdir(), 'fake-adb-'));
  const fakeAdb = (body: string) => writeFileSync(join(dir, 'adb'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  globalThis.fetch = (async () => new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://127.0.0.1:43086/abc' }]))) as typeof fetch;
  process.env.PATH = dir;
  const evaluate = async (_url: string, expression: string) => {
    const action = /"action":"(\w+)"/.exec(expression)?.[1];
    return action === 'getComponents' ? { components: [{ type: 'EditBox' }] } : action === 'findNode' ? { matches: [{ uuid: 'box', activeInHierarchy: true }] } : { x: 1, y: 2 };
  };
  const server = createServer(new NativeConnection('http://127.0.0.1:43086', 10_000, evaluate), { allowRuntimeMutation: true, native: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const text = "hunter2 o'secret";
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    // The fake also echoes its arguments on stderr, as a shell error would.
    fakeAdb('case "$*" in *dumpsys*) echo CocosEditBoxActivity;; *"input text"*) echo "$*" >&2; exit 1;; esac\nexit 0');
    const tool = await client.callTool({ name: 'cocos_type_text', arguments: { uuid: 'box', text } }) as any;
    const flow = await client.callTool({ name: 'cocos_run_steps', arguments: { steps: [{ do: 'type', uuid: 'box', text }] } }) as any;
    assert.equal(tool.structuredContent.message, 'adb shell failed: exit code 1; check adb devices, and set ANDROID_SERIAL when several are attached');
    assert.equal(flow.structuredContent.steps[0].reason, `CDP_UNAVAILABLE: ${tool.structuredContent.message}`);
    assert.doesNotMatch(JSON.stringify([tool, flow]), /hunter2|secret/);
    // No adb at all: the reason is the error code, not the command line.
    rmSync(join(dir, 'adb'));
    const missing = await client.callTool({ name: 'cocos_type_text', arguments: { uuid: 'box', text } }) as any;
    assert.match(missing.structuredContent.message, /^adb shell failed: ENOENT; /);
    assert.doesNotMatch(JSON.stringify(missing), /hunter2|secret/);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
    globalThis.fetch = real.fetch;
    process.env.PATH = real.path;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('run_steps type and drag fail when nothing was typed or dragged', () => evidenceFlows({}, async ({ page, answers, call }) => {
  page.mouse = { move: async () => {}, down: async () => {}, up: async () => {} };
  page.keyboard = { insertText: async () => {}, press: async () => {} };
  const drag = { do: 'drag', path: '/Scene/List', dx: 0, dy: -50 };
  const type = { do: 'type', path: '/Scene/Name', text: 'abc' };
  const stopped = async (step: unknown, reason: string) => {
    const result = flowResult(await call([step, press()]));
    assert.deepEqual([result.completed, result.failedAt, result.notRun, result.steps[0].ok, result.steps[0].reason], [false, 0, 1, false, reason]);
    assert.equal(result.evidence.explanation.explained, 'explainClick');
  };
  // evidenceBridge answers nodeInputPoint with HIDDEN.
  await stopped(drag, 'HIDDEN');
  await stopped(type, 'HIDDEN');
  answers['nodeInputPoint'] = { x: 1, y: 1 };
  answers['selectEditBox'] = false;
  await stopped(type, 'NOT_FOCUSED');
  await stopped({ do: 'repeat', times: 2, steps: [type] }, 'repeat 1/2 step 0 (type): NOT_FOCUSED');
  answers['selectEditBox'] = true;
  const passed = (await call([type, drag])).structuredContent;
  assert.deepEqual(passed.steps.map((step: any) => Object.keys(step).sort()), [['do', 'i', 'ms', 'ok', 'target'], ['do', 'i', 'ms', 'ok', 'target']]);
  assert.equal(passed.completed, true);
}));

// A page whose scene appears after `readyAfter` ms; counts what reached it once the scene existed.
function bootingPage(prefix = 'page.evaluate: Error: ') {
  const game = { readyAt: Infinity, attempts: 0, actions: [] as string[], downs: 0, boot: (ms: number) => { game.readyAt = Date.now() + ms; game.attempts = 0; game.actions = []; game.downs = 0; } };
  const page: any = {
    url: () => 'http://localhost:3000',
    mouse: { move: async () => {}, down: async () => { game.downs++; }, up: async () => {} },
    screenshot: async () => Buffer.from('png'),
    evaluate: async (_fn: unknown, request: any) => {
      if (!request) return 0;
      game.attempts++;
      if (Date.now() < game.readyAt) throw new Error(`${prefix}Active Cocos scene not found (director has no scene yet)\n    at inspectCocos`);
      game.actions.push(request.action);
      if (request.action === 'findNode') return { matches: [{ uuid: 'n', activeInHierarchy: true }] };
      if (request.action === 'nodeInputPoint') return { x: 1, y: 2 };
      return { done: request.action };
    },
  };
  return { game, page };
}

test('runBridge waits for the scene only as long as its timeout and sceneDeadline allow', async () => {
  for (const prefix of ['page.evaluate: Error: ', 'page.evaluate: ', '']) {
    const { game, page } = bootingPage(prefix);
    game.boot(300);
    assert.deepEqual(await runBridge(page, { action: 'runtimeInfo' }), { done: 'runtimeInfo' });
    assert.ok(game.attempts > 1);
    assert.deepEqual(game.actions, ['runtimeInfo']);
  }
  const { game, page } = bootingPage();
  const fails = async (work: () => Promise<unknown>, limit: number) => {
    game.boot(Infinity);
    const started = Date.now();
    await assert.rejects(work(), /Active Cocos scene not found/);
    assert.ok(Date.now() - started < limit, `${Date.now() - started} ms`);
  };
  await fails(() => sceneDeadline.run(0, () => runBridge(page, { action: 'runtimeInfo' })), 100);
  assert.equal(game.attempts, 1);
  await fails(() => runBridge(page, { action: 'runtimeInfo' }, 100), 100);
  await fails(() => runBridge(page, { action: 'runtimeInfo' }, 1_000), 1_100);
  await fails(() => sceneDeadline.run(Date.now() + 700, () => runBridge(page, { action: 'runtimeInfo' })), 800);
  // Only the missing scene is retried: anything else may have run already.
  for (const message of ['page.evaluate: Error: Node not found', 'page.evaluate: Error: Handler threw: Active Cocos scene not found']) {
    let calls = 0;
    await assert.rejects(runBridge({ url: () => '', evaluate: async () => { calls++; throw new Error(message); } } as any, { action: 'pause' }));
    assert.equal(calls, 1, message);
  }
});

test('tools wait for a booting scene and act once, within each flow and wait budget', { timeout: 30_000 }, async () => {
  const { game, page } = bootingPage();
  const baselineDir = mkdtempSync(join(tmpdir(), 'cwi-scene-'));
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true, baselineDir });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const call = async (name: string, args: Record<string, unknown>) => {
    const started = Date.now();
    const result = await client.callTool({ name, arguments: args }) as any;
    return { ...result.structuredContent, ms: Date.now() - started };
  };
  const click = { steps: [{ do: 'click', uuid: 'n' }] };
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    game.boot(400);
    assert.equal((await call('cocos_get_node', { uuid: 'n' })).done, 'getNode');
    game.boot(400);
    assert.equal((await call('cocos_run_steps', click)).completed, true);
    assert.deepEqual([game.actions, game.downs], [['nodeInputPoint'], 1]);
    game.boot(400);
    assert.equal((await call('cocos_set_node_active', { uuid: 'n', active: false })).done, 'setNodeActive');
    assert.deepEqual(game.actions, ['setNodeActive']);

    game.boot(Infinity);
    const never = await call('cocos_get_node', { uuid: 'n' });
    assert.equal(never.code, 'SCENE_NOT_READY');
    assert.ok(never.ms >= 4_000 && never.ms < 6_000, `${never.ms} ms`);

    const flow = await call('cocos_run_steps', { ...click, totalTimeoutMs: 1_000, evidence: true });
    assert.equal(flow.ms < 1_600, true, `${flow.ms} ms`);
    const bounded: Array<[string, Record<string, unknown>]> = [
      ['cocos_wait_for_property', { uuid: 'n', key: 'string', equals: 'x', timeoutMs: 200 }],
      ['cocos_run_steps', { steps: [{ do: 'wait', uuid: 'n', until: 'exists', timeoutMs: 200 }] }],
      ['cocos_run_steps', { steps: [{ do: 'wait_property', uuid: 'n', key: 'string', equals: 'x', timeoutMs: 200 }] }],
      ['cocos_run_steps', { steps: [{ do: 'wait_for', mode: 'any', conditions: [{ on: 'node', uuid: 'n', until: 'exists' }, { on: 'property', uuid: 'n', key: 'string', equals: 'x' }], timeoutMs: 200 }] }],
      ['cocos_run_steps', { steps: [{ do: 'wait_stable', timeoutMs: 200 }] }],
      ['cocos_save_baseline', { name: 'boot', uuid: 'n', timeoutMs: 200 }],
    ];
    for (const [name, args] of bounded) {
      const { ms } = await call(name, args);
      assert.ok(ms < 800, `${JSON.stringify(args)} took ${ms} ms`);
    }

    // Interleaved calls keep their own budgets.
    game.boot(1_500);
    const [short, patient] = await Promise.all([call('cocos_run_steps', { ...click, totalTimeoutMs: 1_000 }), call('cocos_get_node', { uuid: 'n' })]);
    assert.deepEqual([short.completed, patient.done], [false, 'getNode']);
    assert.equal(game.downs, 0);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
    rmSync(baselineDir, { recursive: true, force: true });
  }
});

const never = () => new Promise<never>(() => {});

async function hangingFlows(page: any, work: (run: (steps: unknown[], args?: Record<string, unknown>) => Promise<any>) => Promise<void>) {
  const server = createServer({ page: async () => page, close: async () => {} } as any, { allowRuntimeMutation: true, allowBrowserData: true });
  const client = new Client({ name: 'self-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await work(async (steps, args = {}) => {
      const started = Date.now();
      const result = await client.callTool({ name: 'cocos_run_steps', arguments: { steps, ...args } }) as any;
      return { ...(result.structuredContent ?? JSON.parse(result.content[0].text)), ms: Date.now() - started };
    });
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
const waitRequest = { do: 'wait_network', urlContains: '/api', timeoutMs: 200 };

test('a request history that never answers, from the start, does not outlast the step', { timeout: 10_000 }, async () => {
  const { page } = socketPage();
  const blocked: any = Object.assign(new EventEmitter(), { url: page.url, mainFrame: page.mainFrame, requests: never, consoleMessages: async () => [], pageErrors: async () => [] });
  await hangingFlows(blocked, async run => {
    const result = await run([waitRequest]);
    assert.equal(result.code, 'CDP_UNAVAILABLE');
    assert.match(result.message, /No answer from the page within 1000 ms/);
    assert.ok(result.ms < 3_000, `${result.ms} ms`);
  });
});

test('a request history that stops answering mid-flow ends each wait at its timeout', { timeout: 20_000 }, async () => {
  const { page } = socketPage();
  let answered = Infinity;
  page.requests = () => answered-- > 0 ? Promise.resolve([]) : never();
  await hangingFlows(page, async run => {
    const check = async (step: Record<string, unknown>, ok: number, reason: RegExp) => {
      answered = ok;
      const result = await run([step]);
      assert.match(result.steps[0].reason, reason);
      assert.ok(result.ms < 3_000, `${step['do']}: ${result.ms} ms`);
    };
    // The one answer is the flow baseline.
    await check(waitRequest, 1, /^No request containing "\/api" completed within the timeout$/);
    await check({ do: 'wait_for', mode: 'any', conditions: [{ on: 'network', urlContains: '/api' }], timeoutMs: 200 }, 1, /^Timed out waiting for any/);
    await check({ do: 'wait_frame', timeoutMs: 200 }, 2, /^No WebSocket frame arrived within the timeout/);
    page.evaluate = async () => ({ sceneUuid: 's', paused: false, loadingScene: '', animations: 0, tweens: 0, looping: 0, unrecognized: [] });
    await check({ do: 'wait_stable', timeoutMs: 200 }, 1, /the request list did not answer/);
    // The request list answers, the document lookup after it does not.
    await check({ do: 'wait_stable', timeoutMs: 200 }, 2, /the request list did not answer/);
  });
});

test('a console that never answers does not outlast the flow', { timeout: 20_000 }, async () => {
  const { page } = socketPage();
  page.consoleMessages = never;
  await hangingFlows(page, async run => {
    const start = await run([{ do: 'assert_no_errors' }], { totalTimeoutMs: 1_000 });
    assert.match(start.message, /No answer from the page within 1000 ms/);
    let answers = 1;
    page.consoleMessages = () => answers-- > 0 ? Promise.resolve([]) : never();
    const later = await run([{ do: 'assert_no_errors' }], { totalTimeoutMs: 1_000, evidence: false });
    assert.match(later.steps[0].reason, /No answer from the page/);
    assert.equal(later.consoleErrors, undefined);
    assert.ok(later.ms < 8_000, `${later.ms} ms`);
  });
});

test('tool descriptions point to the reload only where cocos_emulate_device exists', async () => {
  const descriptions = async (options: Parameters<typeof createServer>[1]) => {
    const server = createServer({ page: async () => ({}), close: async () => {} } as any, options);
    const client = new Client({ name: 'self-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    await Promise.allSettled([client.close(), server.close()]);
    return Object.fromEntries(tools.map(tool => [tool.name, tool.description ?? '']));
  };
  const named = ['cocos_console_messages', 'cocos_network_requests', 'cocos_network_request'];
  const full = await descriptions({ allowRuntimeMutation: true, allowBrowserData: true });
  for (const name of [...named, 'cocos_run_steps']) assert.match(full[name]!, /cocos_emulate_device \{"reload": true\}/, name);
  assert.match(full['cocos_emulate_device']!, /^Also the way to reload the page: \{"reload": true\}/);
  for (const options of [{ allowBrowserData: true }, { allowRuntimeMutation: true, allowBrowserData: true, native: true }]) {
    for (const [name, description] of Object.entries(await descriptions(options))) assert.doesNotMatch(description, /cocos_emulate_device \{/, name);
  }
});

const BROWSER_ID = '0f8b6c1e-5d2a-4c47-9a53-secretbrowser';

function userDataDir(content?: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'cwi-auto-'));
  if (content !== undefined) writeFileSync(join(dir, 'DevToolsActivePort'), content);
  return dir;
}

async function closedPort(): Promise<number> {
  const server = createHttpServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('chrome user data dir follows the platform and the config home overrides', () => {
  assert.equal(chromeUserDataDir('darwin', { XDG_CONFIG_HOME: '/x' }, '/home/u'), join('/home/u', 'Library', 'Application Support', 'Google', 'Chrome'));
  assert.equal(chromeUserDataDir('win32', { LOCALAPPDATA: 'C:\\Local' }, 'C:\\u'), join('C:\\Local', 'Google', 'Chrome', 'User Data'));
  assert.equal(chromeUserDataDir('win32', {}, 'C:\\u'), join('C:\\u', 'AppData', 'Local', 'Google', 'Chrome', 'User Data'));
  assert.equal(chromeUserDataDir('linux', { CHROME_CONFIG_HOME: '/c', XDG_CONFIG_HOME: '/x' }, '/home/u'), join('/c', 'google-chrome'));
  assert.equal(chromeUserDataDir('linux', { CHROME_CONFIG_HOME: '', XDG_CONFIG_HOME: '/x' }, '/home/u'), join('/x', 'google-chrome'));
  assert.equal(chromeUserDataDir('linux', {}, '/home/u'), join('/home/u', '.config', 'google-chrome'));
});

test('DevToolsActivePort parsing accepts CRLF and rejects everything else without echoing the id', async t => {
  const path = `/devtools/browser/${BROWSER_ID}`;
  const dirs: string[] = [];
  t.after(() => dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })));
  const dirWith = (content?: string) => { const dir = userDataDir(content); dirs.push(dir); return dir; };
  for (const content of [`9222\n${path}`, `9222\n${path}\n`, `9222\r\n${path}\r\n`]) assert.deepEqual(await readActivePort(dirWith(content)), { port: 9222, path });
  assert.equal((await readActivePort(dirWith(`65535\n${path}`))).port, 65_535);

  const isDirectory = dirWith();
  mkdirSync(join(isDirectory, 'DevToolsActivePort'));
  const bad = ['', '\n', '9222', '9222\n', `\n${path}`, path, `${path}\n9222`, ...['0', '65536', '-1', '+9222', '9222.5', '1e3', '0x50', ' 9222', '9222abc', 'NaN'].map(port => `${port}\n${path}`),
    ...['/devtools/browser/', '/devtools/browser', `/devtools/page/${BROWSER_ID}`, `${path}/..`, '/devtools/browser/..', `${path}?token=1`, `${path}#x`, `${path} x`, `@example.com${path}`, `//example.com${path}`, `ws://example.com${path}`, `\n${path}`, `\\devtools\\browser\\${BROWSER_ID}`].map(line => `9222\n${line}`)];
  for (const dir of [...bad.map(dirWith), dirWith(), isDirectory, join(dirWith(), 'missing')]) {
    await assert.rejects(readActivePort(dir), (error: InspectorError) => {
      assert.equal(error.code, 'CDP_UNAVAILABLE');
      assert.match(error.message, /chrome:\/\/inspect\/#remote-debugging/);
      assert.ok(!inspect(error).includes(BROWSER_ID), error.message);
      return true;
    });
  }
});

test('auto-connect rereads DevToolsActivePort on every connection and waits 30s for the Allow prompt', async t => {
  const dir = userDataDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: Array<[string, { timeout: number; noDefaults?: boolean }]> = [];
  const browsers: Array<ReturnType<typeof fakeBrowser>> = [];
  const connection = new BrowserConnection({ userDataDir: dir }, undefined, async (endpoint, options) => {
    calls.push([endpoint, options]);
    const next = fakeBrowser();
    browsers.push(next);
    return next.browser;
  });
  await assert.rejects(() => connection.page(), /Cannot read DevToolsActivePort: ENOENT/);
  assert.equal(calls.length, 0);
  writeFileSync(join(dir, 'DevToolsActivePort'), '5001\n/devtools/browser/first\n');
  await Promise.all([connection.page(), connection.page()]);
  writeFileSync(join(dir, 'DevToolsActivePort'), '5002\n/devtools/browser/second\n');
  await connection.page();
  browsers[0]!.disconnect();
  await connection.page();
  assert.deepEqual(calls, [
    ['ws://127.0.0.1:5001/devtools/browser/first', { timeout: 30_000, noDefaults: true }],
    ['ws://127.0.0.1:5002/devtools/browser/second', { timeout: 30_000, noDefaults: true }],
  ]);
  await connection.close();
});

test('auto-connect leaves dialogs to the user on every connection, an endpoint connection does not', async t => {
  const dir = userDataDir('5004\n/devtools/browser/dialogs\n');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [target, expected] of [[{ userDataDir: dir }, ['dialog']], ['http://127.0.0.1:9222', []]] as const) {
    const browsers: Array<ReturnType<typeof fakeBrowser>> = [];
    const connection = new BrowserConnection(target, undefined, async () => {
      browsers.push(fakeBrowser());
      return browsers.at(-1)!.browser;
    });
    await connection.page();
    await connection.page();
    browsers[0]!.disconnect();
    await connection.page();
    assert.deepEqual(browsers.map(entry => entry.contextEvents), [expected, expected]);
    await connection.close();
  }
});

test('auto-connect errors hint at the cause and never carry the browser id', async t => {
  const dir = userDataDir(`5003\n/devtools/browser/${BROWSER_ID}\n`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const url = `ws://127.0.0.1:5003/devtools/browser/${BROWSER_ID}`;
  const cases: Array<[unknown, RegExp]> = [
    [new Error(`browserType.connectOverCDP: WebSocket error: connect ECONNREFUSED 127.0.0.1:5003\nCall log:\n  - <ws connecting> ${url}\n`), /stale/],
    [new Error(`browserType.connectOverCDP: Timeout 30000ms exceeded.\nCall log:\n  - <ws connecting> ${url}\n`), /Allow/],
    [new Error(`browserType.connectOverCDP: WebSocket error: ${url} 403 Forbidden id=${BROWSER_ID}\n${url}`), /Allow/],
    [`failed at ${url}`, /unknown error/],
  ];
  for (const [thrown, hint] of cases) {
    const connection = new BrowserConnection({ userDataDir: dir }, undefined, async () => { throw thrown; });
    await assert.rejects(() => connection.page(), (error: InspectorError) => {
      assert.equal(error.code, 'CDP_UNAVAILABLE');
      assert.match(error.message, /at 127\.0\.0\.1:5003: /);
      assert.match(error.message, hint);
      assert.doesNotMatch(error.message, /launch|--cdp-endpoint/);
      assert.ok(!inspect(error).includes(BROWSER_ID), error.message);
      return true;
    });
    await connection.close();
  }
});

test('auto-connect scrubs the id from real Playwright errors, in tool results and in doctor output', async t => {
  // Refuses the WebSocket upgrade and echoes the requested path, the worst case for scrubbing.
  const server = createHttpServer();
  server.on('upgrade', (request, socket) => socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Length: ${request.url!.length}\r\nConnection: close\r\n\r\n${request.url}`));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const dirs = [(server.address() as { port: number }).port, await closedPort()].map(port => userDataDir(`${port}\n/devtools/browser/${BROWSER_ID}\n`));
  dirs.push(userDataDir());
  const exitCode = process.exitCode;
  t.after(() => { server.close(); dirs.forEach(dir => rmSync(dir, { recursive: true, force: true })); });
  for (const dir of dirs) {
    const connection = new BrowserConnection({ userDataDir: dir });
    const mcp = createServer(connection, { allowBrowserData: true });
    const client = new Client({ name: 'test', version: '1' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(serverSide), client.connect(clientSide)]);
    const result = JSON.stringify(await client.callTool({ name: 'cocos_list_pages', arguments: {} }));
    assert.match(result, /CDP_UNAVAILABLE/);
    assert.ok(!result.includes(BROWSER_ID), result);
    await client.close();
    await mcp.close();
    await connection.close();

    let output = '';
    const stdout = t.mock.method(process.stdout, 'write', (chunk: string) => { output += chunk; return true; });
    try {
      await commands.doctor!(['--auto-connect'], dir);
    } finally {
      stdout.mock.restore();
      process.exitCode = exitCode;
    }
    assert.match(output, /FAIL  CDP_UNAVAILABLE[\s\S]*chrome:\/\/inspect/);
    assert.ok(!output.includes(BROWSER_ID), output);
  }
});

const entry = fileURLToPath(new URL('../src/index.js', import.meta.url));
// A temporary home on every platform, so a spawned process can never reach the real Chrome profile.
const isolatedEnv = (home: string) => ({ ...process.env as Record<string, string>, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, CHROME_CONFIG_HOME: home });

test('--auto-connect refuses the flags that name another target', t => {
  const home = userDataDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, [entry, ...args], { env: isolatedEnv(home), input: '', encoding: 'utf8', timeout: 10_000 });
  const conflicts: Array<[string[], RegExp]> = [
    [['--auto-connect', '--cdp-endpoint', 'http://127.0.0.1:9222'], /cannot be combined with --cdp-endpoint/],
    [['--cdp-endpoint', 'http://127.0.0.1:9222', '--auto-connect'], /cannot be combined with --cdp-endpoint/],
    [['--auto-connect', '--native-endpoint', 'http://127.0.0.1:6086'], /cannot be combined with --native-endpoint/],
    [['--auto-connect', '--allow-launch'], /cannot be combined with --allow-launch/],
    [['--auto-connect=true'], /Unknown argument/],
    [['doctor', '--auto-connect', '--cdp-endpoint', 'http://127.0.0.1:9222'], /cannot be combined/],
    [['doctor', '--auto-connect', '--native'], /cannot be combined/],
    [['launch', 'http://localhost:7456/', '--auto-connect'], /Unknown argument: --auto-connect/],
  ];
  for (const [args, message] of conflicts) {
    const result = run(...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }
});

test('--auto-connect wins over COCOS_CDP_ENDPOINT', async t => {
  const home = userDataDir();
  const client = new Client({ name: 'test', version: '1' });
  t.after(async () => { await client.close(); rmSync(home, { recursive: true, force: true }); });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, '--auto-connect'], env: { ...isolatedEnv(home), COCOS_CDP_ENDPOINT: 'http://127.0.0.1:9' } }));
  const result = JSON.stringify(await client.callTool({ name: 'cocos_list_pages', arguments: {} }));
  assert.match(result, /Cannot read DevToolsActivePort/);
  assert.ok(result.includes(JSON.stringify(home).slice(1, -1)), result);
});
