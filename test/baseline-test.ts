import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { crc32, deflateSync, gzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { applyMasks, BaselineStore, comparePixels, diffImage, wholePixels } from '../src/baseline.js';
import { NativeConnection } from '../src/native.js';
import { decodePng, encodePng, type Image } from '../src/png.js';
import { createServer } from '../src/server.js';

type Color = [number, number, number];
const picture = (width: number, height: number, color: (x: number, y: number) => Color): Image => {
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set(color(x, y), (y * width + x) * 4);
  return { width, height, data };
};
const gradient = (width = 7, height = 5) => picture(width, height, (x, y) => [(x * 37 + y * 11) % 256, (x * 5 + y * 91) % 256, (x * y * 29) % 256]);
const temporary = () => mkdtempSync(join(tmpdir(), 'baseline-'));

const chunk = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body, crc32(type)), 0);
  return Buffer.concat([head, body, crc]);
};
const png = (width: number, height: number, color: number, rows: Buffer, interlace = 0, depth = 8) => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([depth, color, 0, 0, interlace], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
};

test('PNG round trips RGB and RGBA', () => {
  const opaque = gradient();
  const rgb = encodePng(opaque);
  assert.equal(rgb[25], 2, 'opaque images are RGB');
  assert.deepEqual(decodePng(rgb), opaque);
  const holed = applyMasks(opaque, [{ x: 1, y: 1, width: 2, height: 2 }]);
  const rgba = encodePng(holed);
  assert.equal(rgba[25], 6);
  assert.deepEqual(decodePng(rgba), holed);
});

test('PNG decoding undoes all five row filters', () => {
  for (const channels of [3, 4]) {
    const width = 6;
    const height = 5;
    const stride = width * channels;
    const pixels = Buffer.from(Array.from({ length: stride * height }, (_, index) => (index * index * 7 + index * 13) % 256));
    const rows = Buffer.alloc((stride + 1) * height);
    // One row per filter type, encoded from the known pixels.
    for (let y = 0; y < height; y++) {
      rows[y * (stride + 1)] = y;
      for (let i = 0; i < stride; i++) {
        const left = i >= channels ? pixels[y * stride + i - channels]! : 0;
        const up = y ? pixels[(y - 1) * stride + i]! : 0;
        const upLeft = y && i >= channels ? pixels[(y - 1) * stride + i - channels]! : 0;
        const estimate = left + up - upLeft;
        const nearest = [left, up, upLeft].reduce((best, next) => Math.abs(estimate - next) < Math.abs(estimate - best) ? next : best);
        const prediction = [0, left, up, Math.floor((left + up) / 2), nearest][y]!;
        rows[y * (stride + 1) + 1 + i] = (pixels[y * stride + i]! - prediction) & 255;
      }
    }
    const decoded = decodePng(png(width, height, channels === 3 ? 2 : 6, rows));
    for (let pixel = 0; pixel < width * height; pixel++) {
      assert.deepEqual([...decoded.data.subarray(pixel * 4, pixel * 4 + channels)], [...pixels.subarray(pixel * channels, pixel * channels + channels)], `pixel ${pixel}, ${channels} channels`);
      if (channels === 3) assert.equal(decoded.data[pixel * 4 + 3], 255);
    }
  }
});

test('PNG decoding refuses damaged, oversized, and unsupported files', () => {
  const good = encodePng(gradient());
  const row = Buffer.from([0, 1, 2, 3]);
  assert.throws(() => decodePng(Buffer.from('not a png at all')), /not a PNG/);
  for (const length of [8, 20, good.length - 20, good.length - 1]) assert.throws(() => decodePng(good.subarray(0, length)), /truncated/, `cut at ${length}`);
  const flipped = Buffer.from(good);
  flipped[good.length - 20]! ^= 1;
  assert.throws(() => decodePng(flipped), /checksum/);
  // Refused from the header alone, before any pixel data is inflated.
  assert.throws(() => decodePng(png(100_000, 100_000, 2, row)), /unsupported size/);
  assert.throws(() => decodePng(png(0, 1, 2, row)), /unsupported size/);
  assert.throws(() => decodePng(png(1, 1, 2, row, 1)), /interlace/);
  assert.throws(() => decodePng(png(1, 1, 3, row)), /only 8-bit/);
  assert.throws(() => decodePng(png(1, 1, 2, row, 0, 16)), /only 8-bit/);
  assert.throws(() => decodePng(png(1, 1, 2, Buffer.from([9, 1, 2, 3]))), /unknown filter/);
  assert.throws(() => decodePng(png(2, 2, 2, row)), /truncated pixel data/);
  // Far more data than the header declares: inflation stops at the declared size.
  assert.throws(() => decodePng(png(1, 1, 2, Buffer.alloc(10_000_000))), (error: NodeJS.ErrnoException) => error.code === 'ERR_BUFFER_TOO_LARGE');
});

test('pixel comparison counts color differences, ignores transparent pixels, and bounds the diff', () => {
  const base = picture(10, 8, () => [100, 100, 100]);
  const same = comparePixels(base, base);
  assert.deepEqual([same.diffPixels, same.maskedPixels, same.diffRatio, same.diffBounds], [0, 0, 0, undefined]);
  const slight = picture(10, 8, () => [110, 100, 100]);
  assert.equal(comparePixels(base, slight).diffPixels, 0, 'within the default threshold');
  assert.equal(comparePixels(base, slight, 0).diffPixels, 80);
  const changed = picture(10, 8, (x, y) => (x === 2 && y === 3) || (x === 6 && y === 5) ? [255, 0, 0] : [100, 100, 100]);
  const result = comparePixels(base, changed);
  assert.deepEqual([result.diffPixels, result.diffRatio, result.diffBounds], [2, 2 / 80, { x: 2, y: 3, width: 5, height: 3 }]);
  const marked = diffImage(changed, result.diff);
  assert.deepEqual([...marked.data.subarray((3 * 10 + 2) * 4, (3 * 10 + 2) * 4 + 4)], [255, 0, 0, 255]);
  assert.notEqual(marked.data[1], 0);
  // A hole in either image is ignored, and the ratio is over the compared pixels only.
  const holed = applyMasks(base, [{ x: 2, y: 3, width: 1, height: 1 }]);
  for (const [first, second] of [[holed, changed], [changed, holed]] as const) {
    const partial = comparePixels(first, second);
    assert.deepEqual([partial.diffPixels, partial.maskedPixels, partial.diffRatio], [1, 1, 1 / 79]);
  }
});

test('masks cover every pixel a rectangle touches, clamped to the image', () => {
  const image = gradient(10, 10);
  const holes = (masks: Array<{ x: number; y: number; width: number; height: number }>) => comparePixels(image, applyMasks(image, masks)).maskedPixels;
  assert.equal(holes([{ x: 1.5, y: 1.5, width: 1, height: 1 }]), 4);
  assert.equal(holes([{ x: -5, y: -5, width: 100, height: 100 }]), 100);
  assert.equal(holes([{ x: 20, y: 0, width: 5, height: 5 }, { x: -9, y: 0, width: 5, height: 5 }]), 0);
  assert.equal(image.data[3], 255, 'the input is not changed');
  assert.deepEqual(wholePixels({ x: 10.0000001, y: -3, width: 4.9999998, height: 8.5 }), { x: 10, y: 0, width: 5, height: 6 });
  assert.deepEqual(wholePixels({ x: 2.5, y: 2.5, width: 2, height: 2 }), { x: 2, y: 2, width: 3, height: 3 });
});

test('baseline store stays inside its directory and never leaves temporary files', async () => {
  const root = temporary();
  const directory = join(root, 'baselines');
  mkdirSync(directory);
  writeFileSync(join(root, 'outside.web.png'), 'outside');
  try {
    assert.throws(() => new BaselineStore(join(root, 'missing'), 'web'), /existing directory/);
    assert.throws(() => new BaselineStore(join(root, 'outside.web.png'), 'web'), /existing directory/);
    const store = new BaselineStore(directory, 'web');
    for (const name of ['../outside', '..', '.hidden', 'a/b', 'a\\b', join(root, 'outside'), '', 'x'.repeat(101)]) {
      await assert.rejects(() => store.read(name), { code: 'BASELINE_ERROR' }, name);
      await assert.rejects(() => store.write(name, gradient(), true), { code: 'BASELINE_ERROR' }, name);
    }
    assert.equal(await store.read('lobby'), undefined);
    assert.equal(await store.write('lobby', gradient(), false), 'lobby.web.png');
    assert.deepEqual(await store.read('lobby'), gradient());
    await assert.rejects(() => store.assertWritable('lobby', false), { code: 'BASELINE_EXISTS' });
    await assert.rejects(() => store.write('lobby', gradient(3, 3), false), { code: 'BASELINE_EXISTS' });
    assert.deepEqual(await store.read('lobby'), gradient(), 'a refused write keeps the old file');
    await store.write('lobby', gradient(3, 3), true);
    assert.equal((await store.read('lobby'))!.width, 3);

    // A symlink or directory under a baseline name is neither followed nor replaced.
    mkdirSync(join(directory, 'folder.web.png'));
    await assert.rejects(() => store.read('folder'), { code: 'BASELINE_ERROR', message: /not a regular file/ });
    await assert.rejects(() => store.write('folder', gradient(), true), { code: 'BASELINE_ERROR' });
    if (process.platform !== 'win32') {
      symlinkSync(join(root, 'outside.web.png'), join(directory, 'link.web.png'));
      symlinkSync(join(root, 'nowhere'), join(directory, 'dangling.web.png'));
      for (const name of ['link', 'dangling']) {
        await assert.rejects(() => store.read(name), { code: 'BASELINE_ERROR', message: /not a regular file/ });
        await assert.rejects(() => store.write(name, gradient(), false), { code: /BASELINE_(EXISTS|ERROR)/ });
        await assert.rejects(() => store.write(name, gradient(), true), { code: 'BASELINE_ERROR' });
      }
      assert.equal(readFileSync(join(root, 'outside.web.png'), 'utf8'), 'outside');
      assert.equal(existsSync(join(root, 'nowhere')), false);
    }

    writeFileSync(join(directory, 'huge.web.png'), '');
    truncateSync(join(directory, 'huge.web.png'), 33 * 1024 * 1024);
    await assert.rejects(() => store.read('huge'), { code: 'BASELINE_ERROR', message: /larger than 32 MB/ });
    writeFileSync(join(directory, 'broken.web.png'), 'broken');
    await assert.rejects(() => store.read('broken'), { code: 'BASELINE_ERROR', message: /not a PNG/ });
    assert.deepEqual(readdirSync(directory).filter(file => file.endsWith('.tmp')), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A fake 2.x/3.x page: `screen` draws the viewport, `nodes` answers lookups by path.
type Node = { bounds?: { x: number; y: number; width: number; height: number } | undefined; active?: boolean; count?: number };
function fakePage(nodes: Record<string, Node> = {}) {
  const state = { screen: (x: number, y: number): Color => [x * 4 % 256, y * 4 % 256, 90], viewport: { x: 0, y: 0, width: 40, height: 30 }, shots: [] as any[], onShot: () => {}, scale: 1 };
  const bridge = (request: any): unknown => {
    const path: string = request.path ?? request.uuid?.slice(3);
    const node = nodes[path];
    if (request.action === 'findNode') return { matches: Array.from({ length: node ? node.count ?? 1 : 0 }, () => ({ uuid: `id:${path}`, path, activeInHierarchy: node!.active !== false })) };
    if (request.action === 'getNodeBounds') return node?.bounds ? { available: true, visible: node.active !== false, clippedViewport: node.bounds } : { available: false, reason: 'NO_UI_TRANSFORM' };
    throw new Error(`unexpected ${request.action}`);
  };
  const page = {
    url: () => 'http://localhost:3000',
    evaluate: async (_fn: unknown, input?: any) => input ? bridge(input) : state.viewport,
    screenshot: async (options: any) => {
      state.shots.push(options);
      state.onShot();
      const { x, y, width, height } = options.clip;
      return encodePng(picture(Math.round(width * state.scale), Math.round(height * state.scale), (column, row) => state.screen(x + column, y + row)));
    },
  };
  return { page, state, bridge };
}

async function withClient(server: ReturnType<typeof createServer>, work: (client: Client, call: (name: string, args: Record<string, unknown>) => Promise<any>) => Promise<void>) {
  const client = new Client({ name: 'baseline-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await work(client, (name, args) => client.callTool({ name, arguments: args }) as Promise<any>);
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
const textOf = (result: any) => JSON.parse(result.content[0].text);
const suffix = `web-${process.platform}`;

test('baseline tools exist only with --baseline-dir and assert_screenshot says so', async () => {
  const { page, state } = fakePage();
  const directory = temporary();
  const browser = { page: async () => page, close: async () => {} } as any;
  try {
    await withClient(createServer(browser, { allowRuntimeMutation: true }), async (client, call) => {
      assert.deepEqual((await client.listTools()).tools.filter(tool => /screenshot|baseline/.test(tool.name)), []);
      const refused = await call('cocos_run_steps', { steps: [{ do: 'assert_screenshot', name: 'lobby' }] });
      assert.deepEqual([refused.isError, textOf(refused).code], [true, 'BASELINE_DISABLED']);
      assert.equal(state.shots.length, 0);
    });
    await withClient(createServer(browser, { baselineDir: directory }), async client => {
      const tools = (await client.listTools()).tools.filter(tool => /screenshot|baseline/.test(tool.name));
      assert.deepEqual(tools.map(tool => [tool.name, tool.annotations?.readOnlyHint, tool.annotations?.destructiveHint]), [['cocos_compare_screenshot', true, false], ['cocos_save_baseline', false, true]]);
    });
    assert.throws(() => createServer(browser, { baselineDir: join(directory, 'missing') }), /existing directory/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('save and compare screenshots, with masks, mismatches, and no resizing', async () => {
  const nodes: Record<string, Node> = {
    '/Scene/Clock': { bounds: { x: 10.4, y: 5, width: 5, height: 4 } },
    '/Scene/Panel': { bounds: { x: 4, y: 4, width: 20, height: 12 } },
    '/Scene/Off': { active: false },
    '/Scene/Twin': { count: 2 },
    '/Scene/Flat': {},
  };
  const { page, state } = fakePage(nodes);
  const directory = temporary();
  const file = (name: string) => join(directory, `${name}.${suffix}.png`);
  try {
    await withClient(createServer({ page: async () => page, close: async () => {} } as any, { baselineDir: directory, allowRuntimeMutation: true }), async (_client, call) => {
      const compare = (args: Record<string, unknown>) => call('cocos_compare_screenshot', { name: 'lobby', timeoutMs: 100, ...args });
      const missing = await compare({});
      assert.deepEqual(missing.structuredContent, { name: 'lobby', passed: false, reason: 'BASELINE_MISSING' });
      assert.deepEqual([readdirSync(directory), state.shots.length], [[], 0], 'compare never writes');

      const masks = [{ path: '/Scene/Clock' }, { x: 30, y: 20, width: 2, height: 2 }, { path: '/Scene/Off' }];
      const saved = await call('cocos_save_baseline', { name: 'lobby', masks });
      assert.deepEqual(saved.structuredContent, { saved: true, name: 'lobby', file: `lobby.${suffix}.png`, width: 40, height: 30, maskedPixels: 24 + 4 });
      assert.deepEqual(state.shots.map(shot => [shot.type, shot.scale, shot.clip]), Array(2).fill(['png', 'css', { x: 0, y: 0, width: 40, height: 30 }]));
      const stored = decodePng(readFileSync(file('lobby')));
      const at = (x: number, y: number) => [...stored.data.subarray((y * 40 + x) * 4, (y * 40 + x) * 4 + 4)];
      // Masked pixels are gone from the file: the clock node covers x 10..15, y 5..8.
      for (const [x, y] of [[10, 5], [15, 8], [30, 20], [31, 21]] as const) assert.deepEqual(at(x, y), [0, 0, 0, 0], `${x},${y}`);
      assert.deepEqual(at(9, 5), [36, 20, 90, 255]);

      const again = await call('cocos_save_baseline', { name: 'lobby' });
      assert.deepEqual([again.isError, textOf(again).code], [true, 'BASELINE_EXISTS']);

      const passed = await compare({ masks });
      assert.deepEqual(passed.structuredContent, { name: 'lobby', passed: true, diffPixels: 0, diffRatio: 0, maskedPixels: 28 });
      assert.equal(passed.content.length, 1);

      // Change inside a mask passes; the same change elsewhere fails with bounds and both images.
      const original = state.screen;
      state.screen = (x, y) => x === 12 && y === 6 ? [255, 255, 255] : original(x, y);
      assert.equal((await compare({ masks })).structuredContent.passed, true);
      state.screen = (x, y) => x >= 20 && x < 24 && y >= 10 && y < 12 ? [255, 255, 255] : original(x, y);
      const failed = await compare({ masks });
      const result = textOf(failed);
      assert.deepEqual([result.passed, result.diffPixels, result.maskedPixels, result.diffBounds, result.actualImage.image, result.diffImage.image], [false, 8, 28, { x: 20, y: 10, width: 4, height: 2 }, 1, 2], failed.content[0].text);
      assert.deepEqual(failed.content.map((block: any) => block.type), ['text', 'image', 'image']);
      assert.deepEqual([...decodePng(Buffer.from(failed.content[2].data, 'base64')).data.subarray((10 * 40 + 20) * 4, (10 * 40 + 20) * 4 + 3)], [255, 0, 0]);
      assert.equal((await compare({ masks, maxDiffRatio: 0.5 })).structuredContent.passed, true);

      // It retries: a screen that settles during the timeout passes.
      let captures = 0;
      state.onShot = () => { if (++captures === 3) state.screen = original; };
      assert.equal((await compare({ masks, timeoutMs: 3_000 })).structuredContent.passed, true);
      assert.equal(captures, 3);
      state.onShot = () => {};

      state.viewport = { x: 0, y: 0, width: 40, height: 29 };
      const resized = textOf(await compare({}));
      assert.deepEqual([resized.passed, resized.reason, resized.baselineSize, resized.actualSize], [false, 'SIZE_MISMATCH', { width: 40, height: 30 }, { width: 40, height: 29 }]);
      state.viewport = { x: 0, y: 0, width: 40, height: 30 };
      assert.equal((await compare({ masks: [{ x: 0, y: 0, width: 40, height: 30 }] })).structuredContent.reason, 'NOTHING_TO_COMPARE');

      // A node target captures its rectangle, and masks stay in viewport pixels.
      const panel = { name: 'panel', path: '/Scene/Panel', masks: [{ x: 4, y: 4, width: 2, height: 1 }] };
      assert.deepEqual((await call('cocos_save_baseline', panel)).structuredContent, { saved: true, name: 'panel', file: `panel.${suffix}.png`, width: 20, height: 12, maskedPixels: 2 });
      state.screen = (x, y) => x === 8 && y === 9 ? [255, 0, 0] : original(x, y);
      assert.deepEqual(textOf(await call('cocos_compare_screenshot', { ...panel, maxDiffRatio: 0, timeoutMs: 100 })).diffBounds, { x: 8, y: 9, width: 1, height: 1 });
      state.screen = original;

      for (const [mask, code] of [[{ path: '/Scene/Twin' }, 'AMBIGUOUS_NODE'], [{ path: '/Scene/Missing' }, 'NODE_NOT_FOUND'], [{ uuid: 'id:/Scene/Missing' }, 'NODE_NOT_FOUND'], [{ path: '/Scene/Flat' }, 'BASELINE_ERROR']] as const) {
        const broken = await compare({ masks: [mask] });
        assert.deepEqual([broken.isError, textOf(broken).code], [true, code], JSON.stringify(mask));
      }
      nodes['/Scene/Off']!.bounds = { x: 1, y: 1, width: 2, height: 2 };
      assert.deepEqual((await compare({ path: '/Scene/Off' })).structuredContent, { name: 'lobby', passed: false, reason: 'OUTSIDE_VIEWPORT' });
      for (const invalid of [{ masks: [{ x: 1, y: 1, width: 1 }] }, { masks: [{}] }, { masks: [{ path: '/a', x: 1, y: 1, width: 1, height: 1 }] }, { masks: Array(21).fill({ path: '/a' }) }, { name: '../x' }, { name: '/etc/passwd' }]) {
        assert.equal((await compare(invalid)).isError, true, JSON.stringify(invalid));
      }

      // A screen that never holds still is not saved.
      let frame = 0;
      state.onShot = () => { frame++; state.screen = () => [frame % 2 * 255, 0, 0]; };
      assert.deepEqual((await call('cocos_save_baseline', { name: 'moving', timeoutMs: 100 })).structuredContent, { saved: false, reason: 'NOT_STABLE' });
      assert.equal(existsSync(file('moving')), false);
      state.onShot = () => {};
      state.screen = original;
      assert.equal((await call('cocos_save_baseline', { name: 'lobby', overwrite: true })).structuredContent.saved, true);
      assert.equal(decodePng(readFileSync(file('lobby'))).data[(5 * 40 + 10) * 4 + 3], 255);
      assert.deepEqual(readdirSync(directory).sort(), [`lobby.${suffix}.png`, `panel.${suffix}.png`]);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a mask that appears during the capture still hides its pixels', async () => {
  const nodes: Record<string, Node> = { '/Scene/Balance': { bounds: { x: 5, y: 5, width: 4, height: 2 }, active: false } };
  const { page, state } = fakePage(nodes);
  const directory = temporary();
  try {
    await withClient(createServer({ page: async () => page, close: async () => {} } as any, { baselineDir: directory }), async (_client, call) => {
      // It appears during the second capture, the one that gets saved.
      state.onShot = () => { if (state.shots.length === 2) nodes['/Scene/Balance']!.active = true; };
      const saved = await call('cocos_save_baseline', { name: 'wallet', masks: [{ path: '/Scene/Balance' }] });
      assert.equal(saved.structuredContent.maskedPixels, 8, saved.content[0].text);
      assert.equal(decodePng(readFileSync(join(directory, `wallet.${suffix}.png`))).data[(5 * 40 + 5) * 4 + 3], 0);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('comparison waits for a node that is not there yet and refuses a scaled capture', async () => {
  const nodes: Record<string, Node> = {};
  const { page, state } = fakePage(nodes);
  const directory = temporary();
  try {
    await withClient(createServer({ page: async () => page, close: async () => {} } as any, { baselineDir: directory }), async (_client, call) => {
      nodes['/Scene/Popup'] = { bounds: { x: 2, y: 2, width: 10, height: 8 } };
      await call('cocos_save_baseline', { name: 'popup', path: '/Scene/Popup' });
      const popup = nodes['/Scene/Popup'];
      delete nodes['/Scene/Popup'];
      setTimeout(() => { nodes['/Scene/Popup'] = popup; }, 250);
      const late = await call('cocos_compare_screenshot', { name: 'popup', path: '/Scene/Popup' });
      assert.equal(late.structuredContent?.passed, true, late.content[0].text);

      // Browser zoom: the image would no longer line up with node bounds and masks.
      state.scale = 0.8;
      assert.equal((await call('cocos_compare_screenshot', { name: 'popup', timeoutMs: 100 })).structuredContent.reason, 'SCALE_MISMATCH');
      assert.deepEqual((await call('cocos_save_baseline', { name: 'zoomed', timeoutMs: 100 })).structuredContent, { saved: false, reason: 'SCALE_MISMATCH' });
      assert.deepEqual(readdirSync(directory), [`popup.${suffix}.png`]);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('run_steps assert_screenshot stops the flow with a diff image, also with evidence', async () => {
  const { page, state } = fakePage();
  const directory = temporary();
  try {
    await withClient(createServer({ page: async () => page, close: async () => {} } as any, { baselineDir: directory, allowRuntimeMutation: true }), async (_client, call) => {
      await call('cocos_save_baseline', { name: 'lobby' });
      const step = { do: 'assert_screenshot', name: 'lobby', timeoutMs: 100 };
      const passed = await call('cocos_run_steps', { steps: [step] });
      assert.equal(passed.structuredContent.completed, true, passed.content[0].text);
      assert.deepEqual(passed.structuredContent.steps[0].value, { name: 'lobby', diffPixels: 0, diffRatio: 0, maskedPixels: 0 });

      state.screen = () => [255, 255, 255];
      for (const evidence of [false, true]) {
        const failed = await call('cocos_run_steps', { evidence, steps: [step, { do: 'sleep', ms: 1 }] });
        const result = textOf(failed);
        assert.deepEqual([result.completed, result.failedAt, result.notRun], [false, 0, 1], failed.content[0].text);
        assert.match(result.steps[0].reason, /^Screenshot "lobby" does not match: 1200 pixel\(s\) differ/);
        assert.equal(result.steps[0].value.image, 1);
        assert.deepEqual(result.steps[0].value.diffBounds, { x: 0, y: 0, width: 40, height: 30 });
        assert.equal(failed.content[1].type, 'image');
        assert.equal(failed.content.length, evidence ? 3 : 2, 'the step returns the diff only; evidence adds its screenshot');
      }
      const missing = await call('cocos_run_steps', { steps: [{ do: 'assert_screenshot', name: 'absent' }] });
      assert.equal(missing.structuredContent.steps[0].reason, 'Screenshot "absent" does not match: BASELINE_MISSING');
      // Top level only.
      assert.equal((await call('cocos_run_steps', { steps: [{ do: 'repeat', times: 1, steps: [step] }] })).isError, true);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('baseline images stay under the response ceiling', async () => {
  const { page, state } = fakePage();
  const directory = temporary();
  // Noise does not compress, so both images must be sampled down.
  const noise = () => [Math.random() * 256, Math.random() * 256, Math.random() * 256] as Color;
  state.viewport = { x: 0, y: 0, width: 600, height: 600 };
  state.screen = () => [0, 0, 0];
  try {
    await withClient(createServer({ page: async () => page, close: async () => {} } as any, { baselineDir: directory, allowRuntimeMutation: true }), async (_client, call) => {
      assert.equal((await call('cocos_save_baseline', { name: 'black' })).structuredContent.saved, true);
      state.screen = noise;
      const failed = await call('cocos_compare_screenshot', { name: 'black', timeoutMs: 100 });
      assert.equal(failed.content.length, 3);
      assert.ok(textOf(failed).actualImage.scale < 1);
      assert.ok(Buffer.byteLength(JSON.stringify(failed), 'utf8') <= 200_000);
      const flow = await call('cocos_run_steps', { steps: [{ do: 'assert_screenshot', name: 'black', timeoutMs: 100 }] });
      assert.equal(flow.content.length, 2);
      assert.ok(flow.content[1].data.length <= 50_000);
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('native save and compare use adb screencap through a fake adb', { skip: process.platform === 'win32' && 'the fake adb is a shell script' }, async () => {
  const real = { fetch: globalThis.fetch, path: process.env.PATH };
  const root = temporary();
  const directory = join(root, 'baselines');
  mkdirSync(directory);
  const screen = join(root, 'screen.gz');
  const calls = join(root, 'calls');
  // RGBX, whose fourth byte is undefined: here 0, which must not read as transparent.
  const draw = (mark: boolean) => {
    const raw = Buffer.alloc(16 + 20 * 40 * 4);
    raw.writeUInt32LE(20, 0);
    raw.writeUInt32LE(40, 4);
    raw.writeUInt32LE(2, 8);
    for (let y = 0; y < 40; y++) for (let x = 0; x < 20; x++) raw.set(mark && x === 3 && y === 4 ? [255, 255, 255, 0] : [x, y, 50, 0], 16 + (y * 20 + x) * 4);
    writeFileSync(screen, gzipSync(raw));
  };
  draw(false);
  writeFileSync(join(root, 'adb'), `#!/bin/sh\necho "$@" >> '${calls}'\nexec /bin/cat '${screen}'\n`, { mode: 0o755 });
  // Only the fake adb is reachable, never a real device.
  process.env.PATH = root;
  globalThis.fetch = (async () => new Response(JSON.stringify([{ webSocketDebuggerUrl: 'ws://127.0.0.1:43086/abc' }]))) as typeof fetch;
  try {
    await withClient(createServer(new NativeConnection('http://127.0.0.1:43086', 10_000, async () => { throw new Error('the whole screen needs no inspector'); }), { native: true, baselineDir: directory }), async (_client, call) => {
      assert.deepEqual((await call('cocos_save_baseline', { name: 'device' })).structuredContent, { saved: true, name: 'device', file: 'device.android.png', width: 20, height: 40, maskedPixels: 0 });
      assert.equal((await call('cocos_compare_screenshot', { name: 'device' })).structuredContent.passed, true);
      draw(true);
      assert.deepEqual(textOf(await call('cocos_compare_screenshot', { name: 'device', maxDiffRatio: 0, timeoutMs: 100 })).diffBounds, { x: 3, y: 4, width: 1, height: 1 });
      assert.equal((await call('cocos_compare_screenshot', { name: 'device', maxDiffRatio: 0, timeoutMs: 100, masks: [{ x: 3, y: 4, width: 1, height: 1 }] })).structuredContent.passed, true);
      assert.deepEqual(new Set(readFileSync(calls, 'utf8').trim().split('\n')), new Set(['exec-out screencap | gzip -1']));
    });
  } finally {
    globalThis.fetch = real.fetch;
    process.env.PATH = real.path;
    rmSync(root, { recursive: true, force: true });
  }
});
