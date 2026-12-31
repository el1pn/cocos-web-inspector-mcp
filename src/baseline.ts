import { randomUUID } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { link, lstat, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Clip } from './bridge.js';
import { InspectorError } from './browser.js';
import { decodePng, encodePng, type Image } from './png.js';

export const baselineName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
export const DEFAULT_THRESHOLD = 0.2;
export const DEFAULT_MAX_DIFF_RATIO = 0.001;
export const DEFAULT_TIMEOUT_MS = 3_000;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const RETRY_MS = 200;

/** The smallest whole-pixel rectangle around `area`; the margin keeps float noise from adding a pixel. */
export function wholePixels(area: Clip): Clip {
  const x = Math.max(0, Math.floor(area.x + 0.001));
  const y = Math.max(0, Math.floor(area.y + 0.001));
  return { x, y, width: Math.max(1, Math.ceil(area.x + area.width - 0.001) - x), height: Math.max(1, Math.ceil(area.y + area.height - 0.001) - y) };
}

/** A copy with every pixel a rectangle (in image pixels) touches made transparent black. */
export function applyMasks(image: Image, masks: Clip[]): Image {
  const data = Buffer.from(image.data);
  for (const mask of masks) {
    const left = Math.max(0, Math.floor(mask.x));
    const top = Math.max(0, Math.floor(mask.y));
    const right = Math.min(image.width, Math.ceil(mask.x + mask.width));
    const bottom = Math.min(image.height, Math.ceil(mask.y + mask.height));
    if (right > left) for (let y = top; y < bottom; y++) data.fill(0, (y * image.width + left) * 4, (y * image.width + right) * 4);
  }
  return { width: image.width, height: image.height, data };
}

export type Comparison = { diffPixels: number; maskedPixels: number; diffRatio: number; diffBounds?: Clip; diff: Uint8Array };

/**
 * Counts pixels whose colors differ in YIQ space (Kotsarenko and Ramos, "Measuring perceived color difference using YIQ").
 * A pixel transparent in either image is ignored. `threshold` 0..1 is the tolerated share of the largest possible difference.
 * ponytail: no anti-aliasing detection and no alpha blending; screenshots are opaque, raise maxDiffRatio for soft edges.
 */
export function comparePixels(expected: Image, actual: Image, threshold = DEFAULT_THRESHOLD): Comparison {
  const total = expected.width * expected.height;
  const diff = new Uint8Array(total);
  const limit = 35_215 * threshold * threshold;
  let diffPixels = 0;
  let maskedPixels = 0;
  let left = expected.width;
  let top = expected.height;
  let right = 0;
  let bottom = 0;
  const a = expected.data;
  const b = actual.data;
  for (let pixel = 0, i = 0; pixel < total; pixel++, i += 4) {
    if (a[i + 3] === 0 || b[i + 3] === 0) { maskedPixels++; continue; }
    const r = a[i]! - b[i]!;
    const g = a[i + 1]! - b[i + 1]!;
    const blue = a[i + 2]! - b[i + 2]!;
    const y = r * 0.29889531 + g * 0.58662247 + blue * 0.11448223;
    const iq = r * 0.59597799 - g * 0.2741761 - blue * 0.32180189;
    const q = r * 0.21147017 - g * 0.52261711 + blue * 0.31114694;
    if (0.5053 * y * y + 0.299 * iq * iq + 0.1957 * q * q <= limit) continue;
    diff[pixel] = 1;
    diffPixels++;
    const x = pixel % expected.width;
    const row = (pixel - x) / expected.width;
    left = Math.min(left, x);
    top = Math.min(top, row);
    right = Math.max(right, x + 1);
    bottom = Math.max(bottom, row + 1);
  }
  const compared = total - maskedPixels;
  return { diffPixels, maskedPixels, diffRatio: compared ? diffPixels / compared : 0, ...(diffPixels ? { diffBounds: { x: left, y: top, width: right - left, height: bottom - top } } : {}), diff };
}

/** The actual image faded to gray, differing pixels red, ignored pixels flat gray. */
export function diffImage(actual: Image, diff: Uint8Array): Image {
  const data = Buffer.alloc(actual.data.length, 255);
  for (let pixel = 0, i = 0; pixel < diff.length; pixel++, i += 4) {
    if (diff[pixel]) { data[i + 1] = 0; data[i + 2] = 0; continue; }
    const gray = actual.data[i + 3] === 0 ? 128 : 160 + ((actual.data[i]! * 0.3 + actual.data[i + 1]! * 0.59 + actual.data[i + 2]! * 0.11) * 95) / 255;
    data.fill(gray, i, i + 3);
  }
  return { width: actual.width, height: actual.height, data };
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
const ioError = (file: string, error: unknown) => error instanceof InspectorError ? error
  : new InspectorError('BASELINE_ERROR', `Baseline ${file}: ${errorCode(error) ?? (error instanceof Error ? error.message : 'failed')}`);
const exists = (file: string) => new InspectorError('BASELINE_EXISTS', `Baseline ${file} already exists; pass overwrite: true to replace it`);

/** Baseline files of one directory. Names cannot leave it, and symlinks or other non-regular files are refused. */
export class BaselineStore {
  readonly #directory: string;

  constructor(directory: string, private readonly suffix: string) {
    try {
      this.#directory = realpathSync(directory);
      if (!statSync(this.#directory).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new Error(`--baseline-dir must be an existing directory: ${directory}`);
    }
  }

  fileName(name: string): string {
    if (!baselineName.test(name)) throw new InspectorError('BASELINE_ERROR', 'Baseline name must be 1-100 letters, digits, dots, underscores, or hyphens, starting with a letter or digit');
    return `${name}.${this.suffix}.png`;
  }

  async #stat(file: string) {
    const stats = await lstat(join(this.#directory, file)).catch(error => {
      if (errorCode(error) === 'ENOENT') return undefined;
      throw ioError(file, error);
    });
    if (stats && !stats.isFile()) throw new InspectorError('BASELINE_ERROR', `Baseline ${file} is not a regular file; symlinks and directories are refused`);
    return stats;
  }

  /** undefined when there is no baseline of this name. */
  async read(name: string): Promise<Image | undefined> {
    const file = this.fileName(name);
    if (!await this.#stat(file)) return undefined;
    try {
      // O_NOFOLLOW closes the gap between lstat and open; Windows has no such flag.
      const handle = await open(join(this.#directory, file), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        if ((await handle.stat()).size > MAX_FILE_BYTES) throw new InspectorError('BASELINE_ERROR', `Baseline ${file} is larger than 32 MB`);
        return decodePng(await handle.readFile());
      } finally {
        await handle.close();
      }
    } catch (error) {
      throw ioError(file, error);
    }
  }

  /** Throws BASELINE_EXISTS early, so a refused save does not capture anything. */
  async assertWritable(name: string, overwrite: boolean): Promise<void> {
    const file = this.fileName(name);
    if (await this.#stat(file) && !overwrite) throw exists(file);
  }

  /** Readers never see a partial file: it is written aside, then linked (create) or renamed (overwrite) into place. */
  async write(name: string, image: Image, overwrite: boolean): Promise<string> {
    const file = this.fileName(name);
    const data = encodePng(image);
    if (data.length > MAX_FILE_BYTES) throw new InspectorError('BASELINE_ERROR', `Baseline ${file} would be larger than 32 MB`);
    const temporary = join(this.#directory, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, data, { flag: 'wx' });
      if (overwrite) {
        await this.#stat(file);
        await rename(temporary, join(this.#directory, file));
      } else {
        // Unlike rename, link fails when the target exists, also one created since the check.
        await link(temporary, join(this.#directory, file));
      }
      return file;
    } catch (error) {
      throw !overwrite && errorCode(error) === 'EEXIST' ? exists(file) : ioError(file, error);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

/** One capture with its mask rectangles; `masks` and `origin` are in viewport pixels. */
export type Grab = (end: number) => Promise<{ image: Image; origin: { x: number; y: number }; masks: Clip[] } | { reason: string }>;

const masked = ({ image, origin, masks }: Exclude<Awaited<ReturnType<Grab>>, { reason: string }>) =>
  applyMasks(image, masks.map(mask => ({ ...mask, x: mask.x - origin.x, y: mask.y - origin.y })));
const sameSize = (first: Image, second: Image) => first.width === second.width && first.height === second.height;
const pause = (until: number) => new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(RETRY_MS, until - Date.now()))));
const size = ({ width, height }: Image) => ({ width, height });
// A popup or scene still loading is not a failure until the time is up.
const notYet = (error: unknown) => error instanceof Error && /Node not found|Active Cocos scene not found/.test(error.message);

export type CompareOptions = { threshold?: number | undefined; maxDiffRatio?: number | undefined; timeoutMs?: number | undefined };
export type CompareOutcome = { result: Record<string, unknown> & { passed: boolean; reason?: string }; actual?: Image; diff?: Image };

/** Captures until the screen matches or the time is up; the outcome is that of the last capture. */
export async function compareWithBaseline(baseline: Image, grab: Grab, options: CompareOptions): Promise<CompareOutcome> {
  const stop = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const once = async (): Promise<CompareOutcome> => {
    const shot = await grab(stop);
    if ('reason' in shot) return { result: { passed: false, reason: shot.reason } };
    const actual = masked(shot);
    // Never resize: a different size is a difference in itself.
    if (!sameSize(baseline, actual)) return { result: { passed: false, reason: 'SIZE_MISMATCH', baselineSize: size(baseline), actualSize: size(actual) }, actual };
    const { diff, diffBounds, diffRatio, diffPixels, maskedPixels } = comparePixels(baseline, actual, options.threshold);
    if (maskedPixels === diff.length) return { result: { passed: false, reason: 'NOTHING_TO_COMPARE', maskedPixels } };
    const passed = diffRatio <= (options.maxDiffRatio ?? DEFAULT_MAX_DIFF_RATIO);
    return {
      result: { passed, diffPixels, diffRatio: Number(diffRatio.toFixed(6)), maskedPixels, ...(!passed && diffBounds ? { diffBounds: { ...diffBounds, x: diffBounds.x + shot.origin.x, y: diffBounds.y + shot.origin.y } } : {}) },
      ...(passed ? {} : { actual, diff: diffImage(actual, diff) }),
    };
  };
  for (;;) {
    try {
      const outcome = await once();
      if (outcome.result.passed || Date.now() >= stop) return outcome;
    } catch (error) {
      if (Date.now() >= stop || !notYet(error)) throw error;
    }
    await pause(stop);
  }
}

/** Saves only a screen that holds still: two captures in a row must match, so no half-finished animation becomes the baseline. */
export async function saveBaseline(store: BaselineStore, name: string, grab: Grab, options: { overwrite?: boolean | undefined; timeoutMs?: number | undefined }): Promise<Record<string, unknown> & { saved: boolean }> {
  const overwrite = options.overwrite ?? false;
  await store.assertWritable(name, overwrite);
  const stop = Date.now() + (options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  let previous: Image | undefined;
  for (let attempt = 1; ; attempt++) {
    const shot = await grab(stop);
    const current = 'reason' in shot ? undefined : masked(shot);
    if (current && previous && sameSize(previous, current)) {
      const { diffRatio, maskedPixels, diff } = comparePixels(previous, current);
      if (maskedPixels === diff.length) return { saved: false, reason: 'NOTHING_TO_COMPARE', maskedPixels };
      if (diffRatio <= DEFAULT_MAX_DIFF_RATIO) return { saved: true, name, file: await store.write(name, current, overwrite), ...size(current), maskedPixels };
    }
    previous = current;
    // At least two captures, however short the timeout.
    if (attempt > 1 && Date.now() >= stop) return { saved: false, reason: 'reason' in shot ? shot.reason : 'NOT_STABLE' };
    await pause(stop);
  }
}
