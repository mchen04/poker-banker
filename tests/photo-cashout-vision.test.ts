import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { inflateSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import { analyzeChipPixels, suppressDuplicates, type AnalyzeOptions } from '../src/client/photo-cashout/vision';
import { bindPhotoCashout, initialPhotoCashout, linesFromDetections, photoCashoutReducer, planCashout, type ColorFamily, type DetectedStack } from '../src/domain/photo-cashout';
import { deriveSession, type SessionSettings } from '../src/domain/session';

const sessionSettings: SessionSettings = {
  id: 'session-1', name: 'Friday', played_on: '2026-12-05', currency: 'USD', status: 'open', location: null, game: null,
  big_blind_minor: '200', started_at: '2026-12-05T18:00:00.000Z', ended_at: null, closed_balanced: null, closed_at: null,
  share_token: null, created_at: '2026-12-05T18:00:00.000Z', updated_at: '2026-12-05T18:00:00.000Z',
};
function table() {
  return deriveSession(sessionSettings, '1', [{ id: 'p1', display_name: 'Ada' }], [], [], '2026-12-05T20:00:00.000Z');
}

const PHOTO_DIR = process.env.POKER_PHOTO_DIR ?? '/Users/michaelchen/.cache/supervise/turns/poker-photo-t_413f7708/photos/dev';
const PHOTO_ROOT = process.env.POKER_PHOTO_ROOT ?? '/Users/michaelchen/.cache/supervise/turns/poker-photo-t_413f7708/photos';
const REQUIRED_PHOTOS = process.env.POKER_REQUIRE_REAL_PHOTOS === '1' || Boolean(process.env.POKER_PHOTO_DIR || process.env.POKER_PHOTO_ROOT);
if (REQUIRED_PHOTOS && !existsSync(PHOTO_DIR)) throw new Error(`Missing photo directory: ${PHOTO_DIR}`);
if (REQUIRED_PHOTOS && !existsSync(PHOTO_ROOT)) throw new Error(`Missing photo root: ${PHOTO_ROOT}`);
if (REQUIRED_PHOTOS && !existsSync(join(PHOTO_ROOT, 'candidates/chips_3915268515.jpg'))) throw new Error(`Missing photo: ${join(PHOTO_ROOT, 'candidates/chips_3915268515.jpg')}`);
if (REQUIRED_PHOTOS && !existsSync(join(PHOTO_ROOT, 'heldout/ab5602_poker_chips.jpg'))) throw new Error(`Missing photo: ${join(PHOTO_ROOT, 'heldout/ab5602_poker_chips.jpg')}`);
const photos = existsSync(PHOTO_DIR);
const work = photos ? mkdtempSync(join(tmpdir(), 'pb-photo-')) : '';
afterAll(() => { if (work) rmSync(work, { recursive: true, force: true }); });

function decodePng(bytes: Buffer) {
  if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0x89504e47) throw new Error('Unsupported file: not a PNG image');
  let offset = 8, width = 0, height = 0, depth = 0, colorType = 0;
  const idat: Buffer[] = [];
  while (offset + 8 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]!; colorType = data[9]!; }
    else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
    offset += 12 + length;
  }
  if (depth !== 8) throw new Error(`Unsupported PNG bit depth ${depth}`);
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0;
  if (!channels) throw new Error(`Unsupported PNG color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const line = new Uint8Array(stride);
  const previous = new Uint8Array(stride);
  let cursor = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[cursor++]!;
    for (let x = 0; x < stride; x++) {
      const value = raw[cursor++]!;
      const left = x >= channels ? line[x - channels]! : 0;
      const up = previous[x]!;
      const upLeft = x >= channels ? previous[x - channels]! : 0;
      let predictor = 0;
      if (filter === 1) predictor = left;
      else if (filter === 2) predictor = up;
      else if (filter === 3) predictor = (left + up) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(up - upLeft), pb = Math.abs(left - upLeft), pc = Math.abs(left + up - 2 * upLeft);
        predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
      }
      line[x] = (value + predictor) & 255;
    }
    for (let x = 0; x < width; x++) {
      const source = x * channels;
      const target = (y * width + x) * 4;
      if (channels === 4) { rgba[target] = line[source]!; rgba[target + 1] = line[source + 1]!; rgba[target + 2] = line[source + 2]!; rgba[target + 3] = line[source + 3]!; }
      else if (channels === 3) { rgba[target] = line[source]!; rgba[target + 1] = line[source + 1]!; rgba[target + 2] = line[source + 2]!; rgba[target + 3] = 255; }
      else { rgba[target] = line[source]!; rgba[target + 1] = line[source]!; rgba[target + 2] = line[source]!; rgba[target + 3] = 255; }
    }
    previous.set(line);
  }
  return { rgba, width, height };
}

function loadPhoto(name: string) {
  const source = join(PHOTO_DIR, name);
  if (name.endsWith('.png')) return decodePng(readFileSync(source));
  const target = join(work, `${name.replace(/\W/g, '_')}.png`);
  const result = spawnSync('sips', ['-s', 'format', 'png', source, '--out', target], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Could not decode ${name}: ${result.stderr || result.stdout}`);
  return decodePng(readFileSync(target));
}

function analyzePhoto(name: string, options?: AnalyzeOptions) {
  const image = loadPhoto(name);
  return { image, stacks: analyzeChipPixels(image.rgba, image.width, image.height, options) };
}

function analyzePhotoAt(relative: string, options?: AnalyzeOptions) {
  const source = join(PHOTO_ROOT, relative);
  const target = join(work, `${relative.replace(/\W/g, '_')}.png`);
  const result = spawnSync('sips', ['-s', 'format', 'png', source, '--out', target], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Could not decode ${relative}: ${result.stderr || result.stdout}`);
  const image = decodePng(readFileSync(target));
  return analyzeChipPixels(image.rgba, image.width, image.height, options);
}

function resizePhoto(name: string, size: number) {
  const target = join(work, `${name.replace(/\W/g, '_')}-${size}.png`);
  const result = spawnSync('sips', ['-Z', String(size), '-s', 'format', 'png', join(PHOTO_DIR, name), '--out', target], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`Could not resize ${name}: ${result.stderr || result.stdout}`);
  return decodePng(readFileSync(target));
}

function findStack(stacks: DetectedStack[], color: ColorFamily) {
  return stacks.find(stack => stack.colorFamily === color);
}

function syntheticStack(color: 'red' | 'white', chips: number, width = 260, chipHeight = 12, bodyWidth = 120) {
  const height = 60 + chips * chipHeight + 30;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 24; rgba[i * 4 + 1] = 32; rgba[i * 4 + 2] = 28; rgba[i * 4 + 3] = 255;
  }
  const left = Math.round((width - bodyWidth) / 2), right = left + bodyWidth, top = 50;
  const body: [number, number, number] = color === 'red' ? [196, 46, 58] : [228, 226, 220];
  const dot: [number, number, number] = color === 'red' ? [246, 244, 236] : [66, 74, 110];
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < y0 + chipHeight - 2; y++) {
      for (let x = left; x <= right; x++) {
        const offset = (y * width + x) * 4;
        const edge = x < left + 3 || x > right - 3;
        rgba[offset] = edge ? body[0] * 0.7 : body[0];
        rgba[offset + 1] = edge ? body[1] * 0.7 : body[1];
        rgba[offset + 2] = edge ? body[2] * 0.7 : body[2];
      }
    }
    const dotY = y0 + Math.round(chipHeight / 2);
    for (let x = left + 8; x <= right - 8; x += 14) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = 0; dx <= 2; dx++) {
          const offset = ((dotY + dy) * width + x + dx) * 4;
          rgba[offset] = dot[0]; rgba[offset + 1] = dot[1]; rgba[offset + 2] = dot[2];
        }
      }
    }
    for (let x = left; x <= right; x++) {
      const offset = ((y0 + chipHeight - 2) * width + x) * 4;
      rgba[offset] = 70; rgba[offset + 1] = 20; rgba[offset + 2] = 26;
    }
  }
  return { rgba, width, height, chips, top, chipHeight };
}

function syntheticDownscaledStack(chips: number, width: number, height: number, chipHeight: number, bodyWidth = 164) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { rgba[i * 4] = 24; rgba[i * 4 + 1] = 32; rgba[i * 4 + 2] = 28; rgba[i * 4 + 3] = 255; }
  const left = Math.round(width * 0.2), right = left + bodyWidth, top = Math.round(height * 0.25);
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < Math.min(height, y0 + chipHeight - 2); y++) {
      for (let x = left; x <= right && x < width; x++) {
        const offset = (y * width + x) * 4;
        const edge = x < left + 3 || x > right - 3;
        rgba[offset] = edge ? 196 * 0.7 : 196;
        rgba[offset + 1] = edge ? 46 * 0.7 : 46;
        rgba[offset + 2] = edge ? 58 * 0.7 : 58;
      }
    }
    const dotY = y0 + Math.round(chipHeight / 2);
    for (let x = left + 8; x <= right - 8; x += 14) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = 0; dx <= 2; dx++) {
          const offset = ((dotY + dy) * width + x + dx) * 4;
          if (offset < 0 || offset + 2 >= rgba.length) continue;
          rgba[offset] = 246; rgba[offset + 1] = 244; rgba[offset + 2] = 236;
        }
      }
    }
    for (let x = left; x <= right && x < width; x++) {
      const offset = ((y0 + chipHeight - 2) * width + x) * 4;
      if (offset < 0 || offset + 2 >= rgba.length) continue;
      rgba[offset] = 70; rgba[offset + 1] = 20; rgba[offset + 2] = 26;
    }
  }
  return { rgba, width, height, chips };
}

function syntheticDarkStack(chips: number, width = 260, chipHeight = 12) {
  const height = 60 + chips * chipHeight + 30;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    rgba[i * 4] = 58; rgba[i * 4 + 1] = 60; rgba[i * 4 + 2] = 62; rgba[i * 4 + 3] = 255;
  }
  const left = 70, right = 190, top = 50;
  const body: [number, number, number] = [20, 21, 24];
  const seam: [number, number, number] = [8, 8, 10];
  const mark: [number, number, number] = [232, 232, 228];
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < y0 + chipHeight - 2; y++) {
      for (let x = left; x <= right; x++) {
        const offset = (y * width + x) * 4;
        rgba[offset] = body[0]; rgba[offset + 1] = body[1]; rgba[offset + 2] = body[2];
      }
    }
    for (let y = y0 + chipHeight - 2; y < y0 + chipHeight; y++) {
      for (let x = left; x <= right; x++) {
        const offset = (y * width + x) * 4;
        rgba[offset] = seam[0]; rgba[offset + 1] = seam[1]; rgba[offset + 2] = seam[2];
      }
    }
    const start = 138 + ((chip * 7) % 28);
    for (let y = y0 + 1; y < y0 + chipHeight - 3; y++) {
      for (let x = start; x < start + 18; x++) {
        const offset = (y * width + x) * 4;
        rgba[offset] = mark[0]; rgba[offset + 1] = mark[1]; rgba[offset + 2] = mark[2];
      }
    }
  }
  return { rgba, width, height, chips, top, chipHeight };
}

function syntheticSmoothBlob(width = 300, height = 300) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  const left = 90, right = 210, top = 60, bottom = 230;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      const inside = x >= left && x <= right && y >= top && y <= bottom;
      if (!inside) { rgba[offset] = 175; rgba[offset + 1] = 168; rgba[offset + 2] = 158; rgba[offset + 3] = 255; continue; }
      const t = (y - top) / (bottom - top);
      let r = 210 - 60 * t, g = 90 - 35 * t, b = 70 - 25 * t;
      if (y >= 132 && y <= 158) { r = r * 0.15 + 236 * 0.85; g = g * 0.15 + 214 * 0.85; b = b * 0.15 + 202 * 0.85; }
      const soft = 6 * Math.sin((x - left) / (right - left) * Math.PI);
      rgba[offset] = Math.max(0, Math.min(255, r - soft));
      rgba[offset + 1] = Math.max(0, Math.min(255, g - soft));
      rgba[offset + 2] = Math.max(0, Math.min(255, b - soft));
      rgba[offset + 3] = 255;
    }
  }
  return { rgba, width, height };
}

function syntheticSliver(chips = 24, width = 260, chipHeight = 10) {
  const height = 60 + chips * chipHeight + 30;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { rgba[i * 4] = 24; rgba[i * 4 + 1] = 32; rgba[i * 4 + 2] = 28; rgba[i * 4 + 3] = 255; }
  const left = 120, right = 134, top = 50;
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < y0 + chipHeight - 2; y++) for (let x = left; x <= right; x++) {
      const offset = (y * width + x) * 4;
      rgba[offset] = 196; rgba[offset + 1] = 46; rgba[offset + 2] = 58;
    }
    for (let x = left; x <= right; x++) {
      const offset = ((y0 + chipHeight - 2) * width + x) * 4;
      rgba[offset] = 70; rgba[offset + 1] = 20; rgba[offset + 2] = 26;
    }
  }
  return { rgba, width, height };
}

function syntheticScene(width: number, height: number, background: readonly [number, number, number] = [24, 32, 28]) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { rgba[i * 4] = background[0]; rgba[i * 4 + 1] = background[1]; rgba[i * 4 + 2] = background[2]; rgba[i * 4 + 3] = 255; }
  return { rgba, width, height };
}

function syntheticWhiteDottedStack(chips: number, width: number, height: number, chipHeight: number, bodyWidth: number, spacing = 14) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { rgba[i * 4] = 24; rgba[i * 4 + 1] = 32; rgba[i * 4 + 2] = 28; rgba[i * 4 + 3] = 255; }
  const left = Math.round(width * 0.2), right = left + bodyWidth, top = Math.round(height * 0.25);
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < Math.min(height, y0 + chipHeight - 2); y++) {
      for (let x = left; x <= right && x < width; x++) {
        const offset = (y * width + x) * 4;
        const edge = x < left + 3 || x > right - 3;
        rgba[offset] = edge ? 241 * 0.7 : 241;
        rgba[offset + 1] = edge ? 239 * 0.7 : 239;
        rgba[offset + 2] = edge ? 233 * 0.7 : 233;
      }
    }
    const dotY = y0 + Math.round(chipHeight / 2);
    for (let x = left + 8; x <= right - 8; x += spacing) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = 0; dx <= 2; dx++) {
          const offset = ((dotY + dy) * width + x + dx) * 4;
          if (offset < 0 || offset + 2 >= rgba.length) continue;
          rgba[offset] = 70; rgba[offset + 1] = 70; rgba[offset + 2] = 70;
        }
      }
    }
    for (let x = left; x <= right && x < width; x++) {
      const offset = ((y0 + chipHeight - 2) * width + x) * 4;
      if (offset < 0 || offset + 2 >= rgba.length) continue;
      rgba[offset] = 90; rgba[offset + 1] = 88; rgba[offset + 2] = 84;
    }
  }
  return { rgba, width, height };
}

function paintWhiteStack(image: { rgba: Uint8ClampedArray; width: number; height: number }, chips: number, left: number, top: number, chipHeight: number, bodyWidth: number) {
  const right = left + bodyWidth;
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < Math.min(image.height, y0 + chipHeight - 2); y++) {
      for (let x = left; x <= right; x++) {
        const offset = (y * image.width + x) * 4;
        const edge = x < left + 3 || x > right - 3;
        image.rgba[offset] = edge ? 241 * 0.7 : 241;
        image.rgba[offset + 1] = edge ? 239 * 0.7 : 239;
        image.rgba[offset + 2] = edge ? 233 * 0.7 : 233;
      }
    }
    const dotY = y0 + Math.round(chipHeight / 2);
    for (let x = left + 8; x <= right - 8; x += 14) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = 0; dx <= 2; dx++) {
          const offset = ((dotY + dy) * image.width + x + dx) * 4;
          if (offset < 0 || offset + 2 >= image.rgba.length) continue;
          image.rgba[offset] = 70; image.rgba[offset + 1] = 70; image.rgba[offset + 2] = 70;
        }
      }
    }
    for (let x = left; x <= right; x++) {
      const offset = ((y0 + chipHeight - 2) * image.width + x) * 4;
      if (offset < 0 || offset + 2 >= image.rgba.length) continue;
      image.rgba[offset] = 90; image.rgba[offset + 1] = 88; image.rgba[offset + 2] = 84;
    }
  }
}

function paintLayeredStack(image: { rgba: Uint8ClampedArray; width: number; height: number }, chips: number, left: number, right: number, top: number, chipHeight: number, dotEvery: number) {
  const body: readonly [number, number, number] = [196, 46, 58];
  const seam: readonly [number, number, number] = [70, 20, 26];
  const dot: readonly [number, number, number] = [246, 244, 236];
  const put = (x: number, y: number, color: readonly [number, number, number]) => {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const offset = (y * image.width + x) * 4;
    image.rgba[offset] = color[0]; image.rgba[offset + 1] = color[1]; image.rgba[offset + 2] = color[2];
  };
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < y0 + chipHeight - 1; y++) for (let x = left; x <= right; x++) put(x, y, body);
    for (let x = left; x <= right; x++) put(x, y0 + chipHeight - 1, seam);
    if (chip % dotEvery === 0) {
      const y = y0 + Math.round(chipHeight / 2);
      for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) put(x + dx, y + dy, dot);
    }
  }
}

function paintTouchingStacks(image: { rgba: Uint8ClampedArray; width: number; height: number }, seamWidth: number, darken: number) {
  const put = (x: number, y: number, color: readonly [number, number, number]) => {
    const offset = (y * image.width + x) * 4;
    image.rgba[offset] = color[0]; image.rgba[offset + 1] = color[1]; image.rgba[offset + 2] = color[2];
  };
  const body: readonly [number, number, number] = [196, 46, 58];
  const seam: readonly [number, number, number] = [70, 20, 26];
  const dot: readonly [number, number, number] = [246, 244, 236];
  for (const [left, right] of [[60, 179], [180, 299]] as const) {
    for (let chip = 0; chip < 10; chip++) {
      const y0 = 60 + chip * 10;
      for (let y = y0; y < y0 + 9; y++) for (let x = left; x <= right; x++) put(x, y, body);
      for (let x = left; x <= right; x++) put(x, y0 + 9, seam);
      const y = y0 + 5;
      for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) put(x + dx, y + dy, dot);
    }
  }
  const center = 180;
  const half = Math.floor(seamWidth / 2);
  const color: readonly [number, number, number] = [196, 46, 58].map(value => Math.round(value * (1 - darken))) as unknown as readonly [number, number, number];
  for (let y = 60; y < 160; y++) for (let x = center - half; x < center - half + seamWidth; x++) put(x, y, color);
}

function paintDoubleDotStack(image: { rgba: Uint8ClampedArray; width: number; height: number }, chips: number, left: number, right: number, top: number, chipHeight: number) {
  const body: readonly [number, number, number] = [196, 46, 58];
  const seam: readonly [number, number, number] = [70, 20, 26];
  const dot: readonly [number, number, number] = [246, 244, 236];
  const put = (x: number, y: number, color: readonly [number, number, number]) => {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const offset = (y * image.width + x) * 4;
    image.rgba[offset] = color[0]; image.rgba[offset + 1] = color[1]; image.rgba[offset + 2] = color[2];
  };
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < y0 + chipHeight - 1; y++) for (let x = left; x <= right; x++) put(x, y, body);
    for (let x = left; x <= right; x++) put(x, y0 + chipHeight - 1, seam);
    for (const offset of [3, chipHeight - 4]) {
      const y = y0 + offset;
      for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -1; dy <= 1; dy++) for (let dx = 0; dx <= 1; dx++) put(x + dx, y + dy, dot);
    }
  }
}

function paintJoinedStacks(image: { rgba: Uint8ClampedArray; width: number; height: number }, count: number, seamWidth: number, darken: number, skipEvery = 0, body: readonly [number, number, number] = [196, 46, 58]) {
  const seam: readonly [number, number, number] = [70, 20, 26];
  const dot: readonly [number, number, number] = [246, 244, 236];
  const put = (x: number, y: number, color: readonly [number, number, number]) => {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const offset = (y * image.width + x) * 4;
    image.rgba[offset] = color[0]; image.rgba[offset + 1] = color[1]; image.rgba[offset + 2] = color[2];
  };
  const stackWidth = 120, startX = 40, top = 60, chips = 10, chipHeight = 10;
  for (let index = 0; index < count; index++) {
    const left = startX + index * stackWidth, right = left + stackWidth - 1;
    for (let chip = 0; chip < chips; chip++) {
      const y0 = top + chip * chipHeight;
      for (let y = y0; y < y0 + chipHeight - 1; y++) for (let x = left; x <= right; x++) put(x, y, body);
      for (let x = left; x <= right; x++) put(x, y0 + chipHeight - 1, seam);
      const dotY = y0 + Math.round(chipHeight / 2);
      for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) put(x + dx, dotY + dy, dot);
    }
  }
  const join = body.map(value => Math.round(value * (1 - darken))) as unknown as readonly [number, number, number];
  const half = Math.floor(seamWidth / 2);
  for (let index = 1; index < count; index++) {
    const center = startX + index * stackWidth;
    for (let y = top; y < top + chips * chipHeight; y++) {
      if (skipEvery > 0 && y % skipEvery === 0) continue;
      for (let x = center - half; x < center - half + seamWidth; x++) put(x, y, join);
    }
  }
}

function paintColoredStack(image: { rgba: Uint8ClampedArray; width: number; height: number }, chips: number, left: number, top: number, chipHeight: number, bodyWidth: number, body: readonly [number, number, number], dotEvery = 1) {
  const right = left + bodyWidth;
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < Math.min(image.height, y0 + chipHeight - 2); y++) {
      for (let x = left; x <= right; x++) {
        const offset = (y * image.width + x) * 4;
        const edge = x < left + 3 || x > right - 3;
        image.rgba[offset] = edge ? body[0] * 0.7 : body[0];
        image.rgba[offset + 1] = edge ? body[1] * 0.7 : body[1];
        image.rgba[offset + 2] = edge ? body[2] * 0.7 : body[2];
      }
    }
    if (chip % dotEvery === 0) {
      const dotY = y0 + Math.round(chipHeight / 2);
      for (let x = left + 8; x <= right - 8; x += 14) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = 0; dx <= 2; dx++) {
            const offset = ((dotY + dy) * image.width + x + dx) * 4;
            if (offset < 0 || offset + 2 >= image.rgba.length) continue;
            image.rgba[offset] = 246; image.rgba[offset + 1] = 244; image.rgba[offset + 2] = 236;
          }
        }
      }
    }
    for (let x = left; x <= right; x++) {
      const offset = ((y0 + chipHeight - 2) * image.width + x) * 4;
      if (offset < 0 || offset + 2 >= image.rgba.length) continue;
      image.rgba[offset] = body[0] * 0.35; image.rgba[offset + 1] = body[1] * 0.35; image.rgba[offset + 2] = body[2] * 0.35;
    }
  }
}

function blurImage(image: { rgba: Uint8ClampedArray; width: number; height: number }) {
  const out = new Uint8ClampedArray(image.rgba.length);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < image.width; x++) {
      for (let channel = 0; channel < 3; channel++) {
        let total = 0, count = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const sampleY = y + dy, sampleX = x + dx;
            if (sampleY < 0 || sampleY >= image.height || sampleX < 0 || sampleX >= image.width) continue;
            total += image.rgba[(sampleY * image.width + sampleX) * 4 + channel]!;
            count++;
          }
        }
        out[(y * image.width + x) * 4 + channel] = total / count;
      }
      out[(y * image.width + x) * 4 + 3] = 255;
    }
  }
  return { rgba: out, width: image.width, height: image.height };
}

function jitterImage(image: { rgba: Uint8ClampedArray; width: number; height: number }, amount = 8) {
  let seed = 7;
  const out = new Uint8ClampedArray(image.rgba);
  for (let index = 0; index < out.length; index += 4) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const delta = (seed % (amount * 2 + 1)) - amount;
    for (let channel = 0; channel < 3; channel++) out[index + channel] = Math.max(0, Math.min(255, out[index + channel]! + delta));
  }
  return { rgba: out, width: image.width, height: image.height };
}

function paintStack(image: { rgba: Uint8ClampedArray; width: number }, chips: number, left: number, top: number, chipHeight = 12, bodyWidth = 120) {
  const right = left + bodyWidth;
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < y0 + chipHeight - 2; y++) {
      for (let x = left; x <= right; x++) {
        const offset = (y * image.width + x) * 4;
        const edge = x < left + 3 || x > right - 3;
        image.rgba[offset] = edge ? 196 * 0.7 : 196;
        image.rgba[offset + 1] = edge ? 46 * 0.7 : 46;
        image.rgba[offset + 2] = edge ? 58 * 0.7 : 58;
      }
    }
    const dotY = y0 + Math.round(chipHeight / 2);
    for (let x = left + 8; x <= right - 8; x += 14) {
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = 0; dx <= 2; dx++) {
          const offset = ((dotY + dy) * image.width + x + dx) * 4;
          image.rgba[offset] = 246; image.rgba[offset + 1] = 244; image.rgba[offset + 2] = 236;
        }
      }
    }
    for (let x = left; x <= right; x++) {
      const offset = ((y0 + chipHeight - 2) * image.width + x) * 4;
      image.rgba[offset] = 70; image.rgba[offset + 1] = 20; image.rgba[offset + 2] = 26;
    }
  }
}

function paintBand(image: { rgba: Uint8ClampedArray; width: number; height: number }, x0: number, x1: number, y0: number, y1: number, rgb: readonly [number, number, number]) {
  for (let y = Math.max(0, y0); y <= Math.min(image.height - 1, y1); y++) {
    for (let x = Math.max(0, x0); x <= Math.min(image.width - 1, x1); x++) {
      const offset = (y * image.width + x) * 4;
      image.rgba[offset] = rgb[0]; image.rgba[offset + 1] = rgb[1]; image.rgba[offset + 2] = rgb[2];
    }
  }
}

function candidate(area: number, rawCount: number, bbox: DetectedStack['bbox']) {
  return { area, rawCount, stack: { bbox } };
}

describe('vision on real chip photographs', () => {
  it.runIf(photos)('counts the clear foreground stacks in a side view without editing', () => {
    const { image, stacks } = analyzePhoto('side_view.jpg');
    expect(image.width).toBeGreaterThan(0);
    expect(stacks).toHaveLength(3);
    const green = findStack(stacks, 'green');
    const red = findStack(stacks, 'red');
    const white = findStack(stacks, 'white');
    expect(green?.rawCount).toBe(4);
    expect(red?.rawCount).toBe(15);
    expect(white?.rawCount).toBe(20);
    expect(green?.confidence).toBe('medium');
    for (const stack of stacks) {
      expect(stack.confidence).not.toBe('low');
      expect(stack.bbox.width).toBeGreaterThan(10);
      expect(stack.bbox.height).toBeGreaterThan(10);
      expect(stack.bbox.x).toBeGreaterThanOrEqual(0);
      expect(stack.bbox.y).toBeGreaterThanOrEqual(0);
      expect(stack.bbox.x + stack.bbox.width).toBeLessThanOrEqual(image.width + 1);
      expect(stack.bbox.y + stack.bbox.height).toBeLessThanOrEqual(image.height + 1);
    }
  });

  it.runIf(photos)('abstains on the tilted mixed-color scene instead of emitting warned estimates', () => {
    const { stacks } = analyzePhoto('v1ll14n_2235120304.jpg');
    expect(stacks).toEqual([]);
  });

  it.runIf(existsSync(join(PHOTO_ROOT, 'candidates/chips_3915268515.jpg')))('reads a dark stack on a bright background without a manual color edit', () => {
    const stacks = analyzePhotoAt('candidates/chips_3915268515.jpg');
    const black = stacks.find(stack => stack.colorFamily === 'black');
    expect(black?.rawCount).toBe(3);
    expect(black?.confidence).not.toBe('high');
  });

  it.runIf(existsSync(join(PHOTO_ROOT, 'heldout/ab5602_poker_chips.jpg')))('abstains on a steep top-down frame instead of guessing stack counts', () => {
    expect(analyzePhotoAt('heldout/ab5602_poker_chips.jpg')).toEqual([]);
  });

  it.runIf(photos)('reports the known side-view counts at native, 800, 1000 and 1400 pixels', () => {
    const cases: [string, number | null][] = [['native', null], ['800', 800], ['1000', 1000], ['1400', 1400]];
    for (const [label, size] of cases) {
      const image = size ? resizePhoto('side_view.jpg', size) : loadPhoto('side_view.jpg');
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      expect(stacks, label).toHaveLength(3);
      expect(findStack(stacks, 'green')?.rawCount, label).toBe(4);
      expect(findStack(stacks, 'red')?.rawCount, label).toBe(15);
      expect(findStack(stacks, 'white')?.rawCount, label).toBe(20);
      for (const stack of stacks) {
        expect(stack.confidence, label).not.toBe('high');
        if (label === 'native') expect(stack.confidence, label).toBe('medium');
      }
    }
  });

  it.runIf(photos)('detects no stacks on a bare table', () => {
    const { stacks } = analyzePhoto('no_chips_table.png');
    expect(stacks).toEqual([]);
  });

  it.runIf(photos)('rejects a text file instead of inventing stacks', () => {
    const source = join(PHOTO_DIR, 'not_an_image.txt');
    expect(existsSync(source)).toBe(true);
    const bytes = readFileSync(source);
    expect(() => decodePng(bytes)).toThrow(/not a PNG image/);
    expect(() => analyzeChipPixels(new Uint8ClampedArray(bytes.buffer, bytes.byteOffset, bytes.byteLength), 12, 5)).toThrow();
  });
});

describe('vision on synthetic stacks', () => {
  it('counts clean stacks from 3 through 70 chips exactly', () => {
    for (const chips of [3, 6, 10, 20, 45, 70]) {
      const image = syntheticStack('red', chips);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      expect(stacks, `chips=${chips}`).toHaveLength(1);
      expect(stacks[0]!.rawCount, `chips=${chips}`).toBe(chips);
      expect(stacks[0]!.confidence, `chips=${chips}`).not.toBe('high');
    }
  });

  it('recovers exact counts and honest confidence for a clean stack after downscaling', () => {
    const cases: [number, number, number, number][] = [
      [1024, 768, 12, 12], [1024, 768, 32, 12], [1024, 768, 10, 12], [1024, 768, 14, 12],
      [960, 720, 12, 12], [960, 720, 32, 12], [1200, 768, 12, 12], [1024, 768, 20, 12],
      [1024, 768, 12, 8], [1024, 768, 12, 20],
    ];
    for (const [width, height, chipHeight, chips] of cases) {
      const image = syntheticDownscaledStack(chips, width, height, chipHeight);
      const stacks = analyzeChipPixels(image.rgba, width, height);
      const label = `${width}x${height} pitch=${chipHeight} chips=${chips}`;
      expect(stacks, label).toHaveLength(1);
      expect(stacks[0]!.rawCount, label).toBe(chips);
      expect(stacks[0]!.confidence, label).toBe('medium');
      expect(stacks[0]!.flags, label).toEqual([]);
    }
  });

  it('detects a known count at the shipped 1100px resize path with matching bounds', () => {
    const image = syntheticDownscaledStack(13, 1200, 800, 20);
    const stacks = analyzeChipPixels(image.rgba, 1200, 800, { maxDimension: 1100 });
    expect(stacks).toHaveLength(1);
    const stack = stacks[0]!;
    expect(stack.rawCount).toBe(13);
    expect(stack.confidence).toBe('medium');
    expect(stack.flags).toEqual([]);
    expect(Math.abs(stack.bbox.x - Math.round(1200 * 0.2))).toBeLessThanOrEqual(4);
    expect(Math.abs(stack.bbox.y - Math.round(800 * 0.25))).toBeLessThanOrEqual(4);
    expect(Math.abs(stack.bbox.width - 164)).toBeLessThanOrEqual(6);
    expect(Math.abs(stack.bbox.height - 260)).toBeLessThanOrEqual(6);
  });

  it('detects a known count on clear input downscaled at or below 0.6 scale', () => {
    const image = syntheticDownscaledStack(13, 1600, 900, 20);
    const stacks = analyzeChipPixels(image.rgba, 1600, 900);
    expect(stacks).toHaveLength(1);
    const stack = stacks[0]!;
    expect(stack.rawCount).toBe(13);
    expect(stack.confidence).toBe('medium');
    expect(stack.flags).toEqual([]);
    expect(Math.abs(stack.bbox.x - Math.round(1600 * 0.2))).toBeLessThanOrEqual(4);
    expect(Math.abs(stack.bbox.y - Math.round(900 * 0.25))).toBeLessThanOrEqual(4);
    expect(Math.abs(stack.bbox.width - 164)).toBeLessThanOrEqual(6);
    expect(Math.abs(stack.bbox.height - 260)).toBeLessThanOrEqual(6);
  });

  it('never reports a harmonic downscaled count with unqualified high confidence', () => {
    const cases: [number, number, number, number][] = [
      [1400, 900, 10, 360], [1800, 900, 8, 360], [1800, 900, 10, 360],
      [1800, 768, 7, 220], [2000, 900, 8, 220], [2000, 900, 8, 360],
    ];
    for (const [width, height, chipHeight, bodyWidth] of cases) {
      const image = syntheticDownscaledStack(13, width, height, chipHeight, bodyWidth);
      const stacks = analyzeChipPixels(image.rgba, width, height);
      const label = `${width}x${height} pitch=${chipHeight} body=${bodyWidth}`;
      for (const stack of stacks) {
        if (stack.rawCount !== 13) expect(stack.confidence === 'high' && stack.flags.length === 0, label).toBe(false);
      }
    }
  });

  it('flags unresolvable chip pitch instead of a high-confidence downscaled count', () => {
    const cases: [number, number, number, number][] = [
      [2000, 768, 7, 120], [2000, 768, 7, 164],
      [1300, 768, 8, 120], [1300, 768, 8, 200], [1300, 768, 8, 320],
      [1300, 900, 7, 120], [1300, 900, 7, 200], [1300, 900, 7, 320],
    ];
    const chips = 20;
    for (const [width, height, chipHeight, bodyWidth] of cases) {
      const image = syntheticDownscaledStack(chips, width, height, chipHeight, bodyWidth);
      const stacks = analyzeChipPixels(image.rgba, width, height);
      const label = `${width}x${height} pitch=${chipHeight} body=${bodyWidth}`;
      expect(stacks, label).toHaveLength(1);
      for (const stack of stacks) {
        if (stack.rawCount !== chips) expect(stack.confidence === 'high' && stack.flags.length === 0, label).toBe(false);
      }
    }
  });

  it('counts wide thin stacks through 70 chips exactly', () => {
    const cases: [number, number, number][] = [[160, 12, 10], [160, 8, 20], [120, 6, 45], [200, 6, 70]];
    for (const [bodyWidth, chipHeight, chips] of cases) {
      const image = syntheticStack('red', chips, bodyWidth + 140, chipHeight, bodyWidth);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      expect(stacks, `body=${bodyWidth} height=${chipHeight} chips=${chips}`).toHaveLength(1);
      expect(stacks[0]!.rawCount, `body=${bodyWidth} height=${chipHeight} chips=${chips}`).toBe(chips);
    }
  });

  it('counts a red stack with visible dot rows', () => {
    const image = syntheticStack('red', 9);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.colorFamily).toBe('red');
    expect(Math.abs(stacks[0]!.rawCount - image.chips)).toBeLessThanOrEqual(1);
    expect(stacks[0]!.confidence).not.toBe('low');
  });

  it('counts a white stack with dark inlays', () => {
    const image = syntheticStack('white', 7);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.colorFamily).toBe('white');
    expect(Math.abs(stacks[0]!.rawCount - image.chips)).toBeLessThanOrEqual(1);
  });

  it('returns no stacks for a flat image and fails cleanly for corrupt data', () => {
    const width = 120, height = 90;
    const felt = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < width * height; i++) { felt[i * 4] = 28; felt[i * 4 + 1] = 88; felt[i * 4 + 2] = 56; felt[i * 4 + 3] = 255; }
    expect(analyzeChipPixels(felt, width, height)).toEqual([]);
    expect(() => analyzeChipPixels(new Uint8ClampedArray(40), 10, 10)).toThrow('Image data is incomplete');
    expect(() => analyzeChipPixels(new Uint8ClampedArray(400), 0, 10)).toThrow('Unsupported image dimensions');
  });

  it('keeps detections stable when the same buffer is analyzed twice', () => {
    const image = syntheticStack('red', 6);
    const first = analyzeChipPixels(image.rgba, image.width, image.height);
    const second = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(second).toEqual(first);
    expect(image.rgba.byteLength).toBe(image.width * image.height * 4);
  });

  it('warns instead of reporting a high-confidence white stack for a dark body with light edge marks', () => {
    const image = syntheticDarkStack(14);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    const overStack = stacks.filter(stack => stack.bbox.x < 200 && stack.bbox.x + stack.bbox.width > 130);
    expect(stacks.some(stack => stack.colorFamily === 'white' && stack.confidence === 'high')).toBe(false);
    for (const stack of overStack) {
      expect(stack.confidence).not.toBe('high');
      expect(stack.flags).toContain('dark_stripes');
    }
  });

  it('rejects or flags a smooth non-chip vertical gradient without repeated layer seams', () => {
    const image = syntheticSmoothBlob();
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks.some(stack => stack.confidence === 'high')).toBe(false);
    const overBlob = stacks.filter(stack => stack.bbox.x < 220 && stack.bbox.x + stack.bbox.width > 80);
    for (const stack of overBlob) expect(stack.flags).toContain('no_layers');
  });

  it('suppresses nested and overlapping duplicate boxes regardless of raw count', () => {
    const large = candidate(8000, 20, { x: 10, y: 10, width: 80, height: 100 });
    const nested = candidate(2000, 52, { x: 20, y: 20, width: 40, height: 70 });
    const overlapping = candidate(7200, 7, { x: 30, y: 20, width: 80, height: 90 });
    const separate = candidate(5000, 18, { x: 140, y: 10, width: 80, height: 100 });
    expect(suppressDuplicates([nested, large, overlapping, separate])).toEqual([large, separate]);
  });

  it('rejects needle-like slivers and extreme vertical aspects without a high-confidence guess', () => {
    const image = syntheticSliver();
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks.some(stack => stack.confidence === 'high')).toBe(false);
    for (const stack of stacks) expect(stack.bbox.height / stack.bbox.width).toBeLessThanOrEqual(6);
  });

  it('keeps a white stack with aligned dark edge spots as one stack at every width', () => {
    const cases: [number, number, number, number, number][] = [
      [10, 1100, 700, 8, 300], [10, 1100, 700, 8, 340], [10, 1000, 700, 8, 300],
      [10, 1050, 700, 8, 300], [12, 1050, 700, 8, 300], [12, 1100, 700, 8, 300],
    ];
    for (const [chips, width, height, chipHeight, bodyWidth] of cases) {
      const image = syntheticWhiteDottedStack(chips, width, height, chipHeight, bodyWidth);
      for (const [variant, input] of [['plain', image], ['blur', blurImage(image)], ['noise', jitterImage(image)]] as const) {
        const label = `${width}x${height} pitch=${chipHeight} body=${bodyWidth} chips=${chips} ${variant}`;
        const stacks = analyzeChipPixels(input.rgba, input.width, input.height);
        expect(stacks, label).toHaveLength(1);
        expect(stacks[0]!.rawCount, label).toBe(chips);
        expect(stacks[0]!.confidence, label).toBe('medium');
        expect(stacks[0]!.flags, label).toEqual([]);
      }
    }
  });

  it('keeps a white stack with only a few aligned edge-spot columns as one stack', () => {
    for (const spacing of [60, 64, 70, 75, 80]) {
      const image = syntheticWhiteDottedStack(10, 1100, 700, 8, 300, spacing);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      const label = `spacing=${spacing}`;
      expect(stacks, label).toHaveLength(1);
      expect(stacks[0]!.rawCount, label).toBe(10);
      expect(stacks[0]!.confidence, label).toBe('medium');
      expect(stacks[0]!.flags, label).toEqual([]);
    }
  });

  it('keeps a white stack with few wide-spaced edge spots as a single detection', () => {
    for (const spacing of [90, 100, 110, 120]) {
      const image = syntheticWhiteDottedStack(10, 1100, 700, 8, 300, spacing);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      const label = `spacing=${spacing}`;
      expect(stacks, label).toHaveLength(1);
      expect(stacks[0]!.rawCount, label).toBe(10);
      if (stacks[0]!.flags.includes('unseparated')) expect(stacks[0]!.confidence, label).not.toBe('high');
    }
  });

  it('does not flag adjacent different-color stacks as an unseparated same-color split', () => {
    for (const [leftWidth, rightWidth] of [[200, 80], [200, 70], [180, 60]] as const) {
      const image = syntheticScene(700, 400);
      paintColoredStack(image, 10, 100, 100, 8, leftWidth, [196, 46, 58]);
      paintColoredStack(image, 10, 102 + leftWidth, 100, 8, rightWidth, [30, 130, 70]);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      const label = `widths=${leftWidth}/${rightWidth}`;
      expect(stacks, label).toHaveLength(2);
      expect(stacks.map(stack => stack.colorFamily).sort(), label).toEqual(['green', 'red']);
      for (const stack of stacks) {
        expect(stack.flags, label).not.toContain('unseparated');
        expect(stack.confidence, label).toBe('medium');
      }
    }
  });

  it('flags alternating edge-dot stacks instead of trusting the dot harmonic', () => {
    const control = syntheticScene(400, 300);
    paintLayeredStack(control, 12, 80, 320, 60, 10, 1);
    const controlled = analyzeChipPixels(control.rgba, control.width, control.height);
    expect(controlled).toHaveLength(1);
    expect(controlled[0]!.rawCount).toBe(12);
    expect(controlled[0]!.confidence).toBe('medium');
    expect(controlled[0]!.flags).toEqual([]);
    for (const every of [2, 3]) {
      const image = syntheticScene(400, 300);
      paintLayeredStack(image, 12, 80, 320, 60, 10, every);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      const label = `dots every ${every}`;
      expect(stacks, label).toHaveLength(1);
      expect(stacks[0]!.flags, label).toContain('pitch_mismatch');
      expect(stacks[0]!.confidence, label).not.toBe('high');
    }
  });

  it('flags every-third and every-fourth edge-dot harmonics for 12 and 16 chips', () => {
    for (const chips of [12, 16]) {
      for (const every of [3, 4]) {
        const image = syntheticScene(400, 400);
        paintLayeredStack(image, chips, 80, 320, 60, 10, every);
        const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
        const label = `chips=${chips} every=${every}`;
        expect(stacks, label).toHaveLength(1);
        expect(stacks[0]!.rawCount, label).toBe(chips);
        expect(stacks[0]!.flags, label).toContain('pitch_mismatch');
        expect(stacks[0]!.confidence, label).not.toBe('high');
      }
    }
  });

  it('flags a dot-vs-seam mismatch when the dot pitch is finer than the layer seams', () => {
    const image = syntheticScene(400, 400);
    paintDoubleDotStack(image, 12, 80, 320, 60, 14);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.flags).toContain('pitch_mismatch');
    expect(stacks[0]!.confidence).not.toBe('high');
  });

  it('prices one white stack once instead of doubling an accidental split', () => {
    const image = syntheticWhiteDottedStack(10, 1100, 700, 8, 300);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(1);
    const session = table();
    let state = initialPhotoCashout(bindPhotoCashout(session, 'p1', 'op-1'), 'USD');
    state = photoCashoutReducer(state, { type: 'detections', currency: 'USD', photo: { width: image.width, height: image.height }, detections: stacks });
    expect(state.lines).toHaveLength(1);
    const id = state.lines[0]!.id;
    state = photoCashoutReducer(state, { type: 'count', id, count: '3' });
    state = photoCashoutReducer(state, { type: 'denomination', id, denomination: '5' });
    state = photoCashoutReducer(state, { type: 'completeness', confirmed: true });
    const plan = planCashout(state, session);
    expect(plan.ok).toBe(true);
    if (plan.ok) expect(plan.entry.amount_minor).toBe('1500');
  });

  it('never reports a subtly seamed joined stack as a clean high-confidence count', () => {
    const control = syntheticScene(420, 300);
    paintTouchingStacks(control, 2, 0.35);
    const controlled = analyzeChipPixels(control.rgba, control.width, control.height);
    expect(controlled.length).toBeGreaterThanOrEqual(1);
    if (controlled.length === 1) {
      expect(controlled[0]!.flags).toContain('unseparated');
      expect(controlled[0]!.confidence).not.toBe('high');
    } else {
      expect(controlled.map(stack => stack.rawCount).sort((left, right) => left - right)).toEqual([10, 10]);
      expect(controlled.every(stack => stack.confidence !== 'high')).toBe(true);
    }
    for (const seamWidth of [1, 2, 3, 4, 5, 6, 8]) {
      for (const darken of [0.13, 0.2, 0.35]) {
        const image = syntheticScene(420, 300);
        paintTouchingStacks(image, seamWidth, darken);
        const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
        const label = `seam=${seamWidth} darken=${darken}`;
        expect(stacks, label).not.toHaveLength(0);
        if (stacks.length === 1) {
          expect(stacks[0]!.flags, label).toContain('unseparated');
          expect(stacks[0]!.confidence, label).not.toBe('high');
        } else {
          expect(stacks, label).toHaveLength(2);
        }
      }
    }
  });

  it('flags three touching same-color stacks as an unresolved join', () => {
    const image = syntheticScene(420, 300);
    paintJoinedStacks(image, 3, 3, 0.35);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect([0, 1, 3]).toContain(stacks.length);
    if (stacks.length === 1) {
      expect(stacks[0]!.flags).toContain('unseparated');
      expect(stacks[0]!.confidence).not.toBe('high');
    }
    expect(stacks.some(stack => stack.confidence === 'high' && stack.flags.length === 0)).toBe(false);
  });

  it('flags a subtle join whose vertical seam is interrupted, wide or dimly lit', () => {
    const cases: [string, number, number, number, number, readonly [number, number, number]][] = [
      ['interrupted', 2, 3, 0.13, 5, [196, 46, 58]],
      ['wide', 2, 4, 0.13, 0, [196, 46, 58]],
      ['dim', 2, 3, 0.09, 0, [120, 40, 48]],
    ];
    for (const [label, count, seamWidth, darken, skipEvery, body] of cases) {
      const image = syntheticScene(420, 300);
      paintJoinedStacks(image, count, seamWidth, darken, skipEvery, body);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      expect(stacks, label).not.toHaveLength(0);
      if (stacks.length === 1) {
        expect(stacks[0]!.flags, label).toContain('unseparated');
        expect(stacks[0]!.confidence, label).not.toBe('high');
      } else {
        expect(stacks, label).toHaveLength(count);
      }
    }
  });

  it('still separates white stacks at a visible rim gap and at a height step', () => {
    const gap = syntheticScene(700, 400);
    paintWhiteStack(gap, 10, 120, 100, 8, 200);
    paintWhiteStack(gap, 10, 330, 100, 8, 200);
    const gapStacks = analyzeChipPixels(gap.rgba, gap.width, gap.height);
    expect(gapStacks).toHaveLength(2);
    expect(gapStacks.map(stack => stack.rawCount).sort((left, right) => left - right)).toEqual([10, 10]);
    expect(gapStacks.every(stack => stack.confidence !== 'low')).toBe(true);
    const step = syntheticScene(700, 400);
    paintWhiteStack(step, 8, 120, 96, 8, 200);
    paintWhiteStack(step, 12, 320, 64, 8, 200);
    const stepStacks = analyzeChipPixels(step.rgba, step.width, step.height);
    expect(stepStacks).toHaveLength(2);
    expect(stepStacks.map(stack => stack.rawCount).sort((left, right) => left - right)).toEqual([8, 12]);
    expect(stepStacks.every(stack => stack.confidence !== 'low')).toBe(true);
  });
});



function paintSeamStack(image: { rgba: Uint8ClampedArray; width: number; height: number }, chips: number, left: number, top: number, chipHeight: number, bodyWidth: number, body: readonly [number, number, number], dotEvery = 1) {
  const right = left + bodyWidth;
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    const bodyEnd = y0 + chipHeight - 2;
    for (let y = y0; y < bodyEnd; y++) {
      for (let x = left; x <= right && x < image.width; x++) {
        const offset = (y * image.width + x) * 4;
        const edge = x < left + 3 || x > right - 3;
        const scale = edge ? 0.7 : 1;
        image.rgba[offset] = body[0] * scale; image.rgba[offset + 1] = body[1] * scale; image.rgba[offset + 2] = body[2] * scale;
      }
    }
    for (let y = bodyEnd; y < y0 + chipHeight; y++) {
      for (let x = left; x <= right && x < image.width; x++) {
        const offset = (y * image.width + x) * 4;
        image.rgba[offset] = body[0] * 0.35; image.rgba[offset + 1] = body[1] * 0.35; image.rgba[offset + 2] = body[2] * 0.35;
      }
    }
    if (chip % dotEvery === 0) {
      const dotY = y0 + Math.round(chipHeight / 2);
      for (let x = left + 8; x <= right - 8; x += 14) {
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = 0; dx <= 2; dx++) {
            const offset = ((dotY + dy) * image.width + x + dx) * 4;
            if (offset < 0 || offset + 2 >= image.rgba.length) continue;
            image.rgba[offset] = 246; image.rgba[offset + 1] = 244; image.rgba[offset + 2] = 236;
          }
        }
      }
    }
  }
}

describe('vision trust model and general safeguards', () => {
  it('never reports high confidence and always needs verification', () => {
    const images = [syntheticStack('red', 10), syntheticStack('white', 12), syntheticStack('red', 8)];
    for (const image of images) {
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      expect(stacks.length).toBeGreaterThan(0);
      for (const stack of stacks) expect(stack.confidence).not.toBe('high');
    }
    const [line] = linesFromDetections([{ id: 'stack-1', label: 'Stack 1', colorFamily: 'red', swatchHex: '#c0392b', bbox: { x: 0, y: 0, width: 30, height: 60 }, seamYs: [], rawCount: 7, confidence: 'medium', flags: [] }], 'USD');
    expect(line!.needsVerification).toBe(true);
    expect(line!.countConfirmed).toBe(false);
  });

  it('flags a frame-bottom gray card or hand even when it runs off the frame', () => {
    for (const occluder of [[82, 84, 88], [214, 164, 132]] as const) {
      for (const k of [3, 6, 10]) {
        const image = syntheticScene(320, 320);
        paintStack(image, 14, 90, 50, 12, 120);
        paintBand(image, 90, 210, 50 + k * 12, 319, occluder);
        const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
        const label = `occluder=${occluder.join(',')} visible=${k}`;
        expect(stacks, label).toHaveLength(1);
        expect(stacks[0]!.flags, label).toContain('occluded');
        expect(stacks[0]!.confidence, label).toBe('low');
      }
    }
  });

  it('cross-checks edge dots against layer seams for blue and black stacks', () => {
    const cases: [string, readonly [number, number, number], number, number, number][] = [
      ['blue', [40, 70, 180], 8, 16, 180],
      ['black', [20, 21, 24], 13, 12, 160],
    ];
    for (const [family, body, chips, chipHeight, bodyWidth] of cases) {
      const control = syntheticScene(400, 100 + chips * chipHeight + 60, [210, 205, 195]);
      paintSeamStack(control, chips, 40, 50, chipHeight, bodyWidth, body, 1);
      const controlStacks = analyzeChipPixels(control.rgba, control.width, control.height);
      const controlLabel = `${family} dotEvery=1`;
      expect(controlStacks, controlLabel).toHaveLength(1);
      expect(controlStacks[0]!.rawCount, controlLabel).toBe(chips);
      expect(controlStacks[0]!.confidence, controlLabel).not.toBe('high');
      for (const dotEvery of [2, 3]) {
        const image = syntheticScene(400, 100 + chips * chipHeight + 60, [210, 205, 195]);
        paintSeamStack(image, chips, 40, 50, chipHeight, bodyWidth, body, dotEvery);
        const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
        const label = `${family} dotEvery=${dotEvery}`;
        if (stacks.length === 0) continue;
        expect(stacks, label).toHaveLength(1);
        expect(stacks[0]!.flags, label).toContain('pitch_mismatch');
        expect(stacks[0]!.confidence, label).toBe('low');
      }
    }
  });

  it('flags faint continuous seams between touching same-color stacks', () => {
    for (const seamWidth of [3, 4, 6, 8]) {
      for (const darken of [0.02, 0.04, 0.06]) {
        const image = syntheticScene(420, 300);
        paintTouchingStacks(image, seamWidth, darken);
        const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
        const label = `seam=${seamWidth} darken=${darken}`;
        expect(stacks, label).not.toHaveLength(0);
        if (stacks.length === 1) {
          expect(stacks[0]!.flags, label).toContain('unseparated');
          expect(stacks[0]!.confidence, label).not.toBe('high');
        } else {
          expect(stacks, label).toHaveLength(2);
        }
      }
    }
  });
});

describe('vision on obscured and touching stacks', () => {
  it('flags a stack whose lower layers are hidden behind felt, a card or a hand', () => {
    for (const occluder of [[28, 72, 48], [82, 84, 88], [214, 164, 132]] as const) {
      for (const [x0, x1] of [[70, 190], [40, 220]] as const) {
        const image = syntheticScene(260, 240);
        paintStack(image, 12, 70, 50);
        paintBand(image, x0, x1, 164, 206, occluder);
        const label = `${occluder.join(',')} x=${x0}..${x1}`;
        const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
        expect(stacks, label).toHaveLength(1);
        expect(stacks[0]!.rawCount, label).toBe(9);
        expect(stacks[0]!.confidence, label).toBe('low');
        expect(stacks[0]!.flags, label).toContain('occluded');
      }
    }
  });

  it('flags glare across the top or the middle of a stack as a reflection', () => {
    for (const [from, span] of [[0, 3], [5, 4]] as const) {
      const image = syntheticScene(260, 280);
      paintStack(image, 15, 70, 50);
      paintBand(image, 70, 190, 50 + from * 12, 50 + (from + span) * 12 - 1, [248, 248, 246]);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      expect(stacks.length, `from=${from}`).toBeGreaterThan(0);
      expect(stacks[0]!.rawCount, `from=${from}`).toBeLessThan(15);
      expect(stacks.some(stack => stack.flags.includes('reflection') && stack.confidence === 'low'), `from=${from}`).toBe(true);
      expect(stacks.some(stack => stack.confidence === 'high' && !stack.flags.includes('reflection')), `from=${from}`).toBe(false);
    }
  });

  it('does not present a stack overlapped by a foreground stack as a clean count', () => {
    const image = syntheticScene(420, 500);
    paintStack(image, 20, 120, 40);
    paintStack(image, 6, 145, 40 + Math.round(14 * 12));
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks.length).toBeGreaterThan(0);
    expect(stacks.some(stack => stack.confidence === 'high')).toBe(false);
    expect(stacks.some(stack => stack.flags.includes('occluded') && stack.confidence === 'low')).toBe(true);
  });

  it('does not split one stack into a phantom high-confidence piece under a lower-side occluder', () => {
    const image = syntheticScene(300, 320, [28, 88, 56]);
    paintStack(image, 20, 60, 50, 12, 100);
    paintBand(image, 110, image.width - 1, 50 + 8 * 12, image.height - 1, [22, 30, 26]);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks.length).toBeLessThanOrEqual(1);
    expect(stacks.some(stack => stack.confidence === 'high' && !stack.flags.includes('occluded'))).toBe(false);
    expect(stacks.every(stack => stack.confidence === 'low' && stack.flags.includes('occluded'))).toBe(true);
  });

  it('separates two touching same-color stacks at their rim shading', () => {
    const image = syntheticScene(400, 320);
    paintStack(image, 5, 70, 120);
    paintStack(image, 5, 190, 120);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.rawCount).toBe(5);
    expect(stacks[0]!.flags).toContain('unseparated');
    expect(stacks[0]!.confidence).toBe('low');
  });

  it('treats an equal-top bottom step as an occluded region instead of a payable split', () => {
    const image = syntheticScene(400, 320);
    paintStack(image, 8, 70, 90);
    paintStack(image, 12, 190, 90);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.confidence).toBe('low');
    expect(stacks[0]!.flags).toContain('occluded');
  });
});

describe('photo cash-out ambiguous stack boundaries', () => {
  type Img = { rgba: Uint8ClampedArray; width: number; height: number };
  const RED: [number, number, number] = [196, 46, 58];
  const WHITE: [number, number, number] = [241, 239, 233];
  function scene(width: number, height: number): Img {
    const image = { rgba: new Uint8ClampedArray(width * height * 4), width, height };
    for (let index = 0; index < width * height; index++) {
      image.rgba[index * 4] = 24; image.rgba[index * 4 + 1] = 32; image.rgba[index * 4 + 2] = 28; image.rgba[index * 4 + 3] = 255;
    }
    return image;
  }
  function put(image: Img, x: number, y: number, color: readonly [number, number, number], scale = 1) {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const offset = (y * image.width + x) * 4;
    image.rgba[offset] = color[0] * scale; image.rgba[offset + 1] = color[1] * scale; image.rgba[offset + 2] = color[2] * scale; image.rgba[offset + 3] = 255;
  }
  function paintStack(image: Img, chips: number, left: number, top: number, pitch: number, width: number, body: readonly [number, number, number], dot: readonly [number, number, number], stripe?: { rgb: readonly [number, number, number]; width: number; positions: number[] }) {
    const right = left + width;
    const seam: [number, number, number] = [body[0] * 0.35, body[1] * 0.35, body[2] * 0.35];
    for (let chip = 0; chip < chips; chip++) {
      const y0 = top + chip * pitch;
      for (let y = y0; y < Math.min(image.height, y0 + pitch - 2); y++) for (let x = left; x <= right && x < image.width; x++) put(image, x, y, body, x < left + 3 || x > right - 3 ? 0.7 : 1);
      const dotY = y0 + Math.round(pitch / 2);
      for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) put(image, x + dx, dotY + dy, dot);
      for (let x = left; x <= right && x < image.width; x++) put(image, x, y0 + pitch - 2, seam);
      if (stripe) for (const position of stripe.positions) {
        const sx = left + Math.round(width * position);
        for (let y = y0; y < Math.min(image.height, y0 + pitch - 2); y++) for (let x = sx; x < sx + stripe.width && x < image.width; x++) put(image, x, y, stripe.rgb);
      }
    }
  }
  it('never turns aligned vertical stripes on one stack into payable duplicates', () => {
    for (const stripeWidth of [3, 4, 5, 6, 8, 10, 12, 14, 16]) {
      const red = scene(1100, 760);
      paintStack(red, 10, 260, 152, 10, 200, RED, [246, 244, 236], { rgb: WHITE, width: stripeWidth, positions: [0.45, 0.55] });
      const redStacks = analyzeChipPixels(red.rgba, red.width, red.height);
      const redLabel = `red stripes ${stripeWidth}`;
      expect(redStacks, redLabel).toHaveLength(1);
      expect(redStacks[0]!.rawCount, redLabel).toBe(10);
      expect(redStacks[0]!.confidence, redLabel).toBe('low');
      expect(redStacks[0]!.flags, redLabel).toContain('unseparated');
    }
    for (const stripeWidth of [3, 4, 5, 6, 8, 10, 12]) {
      const white = scene(1100, 760);
      paintStack(white, 12, 300, 140, 12, 220, WHITE, [70, 70, 70], { rgb: [20, 21, 24], width: stripeWidth, positions: [0.5] });
      const whiteStacks = analyzeChipPixels(white.rgba, white.width, white.height);
      const whiteLabel = `white column ${stripeWidth}`;
      expect(whiteStacks, whiteLabel).toHaveLength(1);
      expect(whiteStacks[0]!.rawCount, whiteLabel).toBe(12);
      expect(whiteStacks[0]!.confidence, whiteLabel).toBe('low');
      expect(whiteStacks[0]!.flags, whiteLabel).toContain('unseparated');
    }
  });

  it('treats bright and dark equal-height rim joins as one unresolved region', () => {
    for (const rim of [WHITE, [70, 20, 26] as [number, number, number]]) {
      const image = scene(1100, 760);
      paintStack(image, 12, 260, 140, 16, 200, RED, [246, 244, 236]);
      paintStack(image, 12, 460, 140, 16, 200, RED, [246, 244, 236]);
      for (let y = 140; y < 140 + 12 * 16; y++) for (let x = 459; x <= 460; x++) put(image, x, y, rim);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      expect(stacks).toHaveLength(1);
      expect(stacks[0]!.confidence).toBe('low');
      expect(stacks[0]!.flags).toContain('unseparated');
      expect(stacks[0]!.rawCount).toBeLessThan(24);
    }
  });

  it('keeps a plain stack usable', () => {
    const image = scene(1100, 760);
    paintStack(image, 10, 260, 152, 10, 200, RED, [246, 244, 236]);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.rawCount).toBe(10);
    expect(stacks[0]!.confidence).toBe('medium');
    expect(stacks[0]!.flags).toEqual([]);
  });
});

describe('photo cash-out region evidence', () => {
  type Img = { rgba: Uint8ClampedArray; width: number; height: number };
  const RED: [number, number, number] = [196, 46, 58];
  const WHITE: [number, number, number] = [241, 239, 233];
  const FELT: [number, number, number] = [24, 32, 28];
  function scene(width: number, height: number): Img {
    const image = { rgba: new Uint8ClampedArray(width * height * 4), width, height };
    for (let index = 0; index < width * height; index++) {
      image.rgba[index * 4] = FELT[0]; image.rgba[index * 4 + 1] = FELT[1]; image.rgba[index * 4 + 2] = FELT[2]; image.rgba[index * 4 + 3] = 255;
    }
    return image;
  }
  function put(image: Img, x: number, y: number, color: readonly [number, number, number], scale = 1) {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const offset = (y * image.width + x) * 4;
    image.rgba[offset] = color[0] * scale; image.rgba[offset + 1] = color[1] * scale; image.rgba[offset + 2] = color[2] * scale; image.rgba[offset + 3] = 255;
  }
  function paintStack(image: Img, chips: number, left: number, top: number, pitch: number, width: number, body: readonly [number, number, number], dot: readonly [number, number, number]) {
    const right = left + width - 1;
    const seam: [number, number, number] = [body[0] * 0.35, body[1] * 0.35, body[2] * 0.35];
    for (let chip = 0; chip < chips; chip++) {
      const y0 = top + chip * pitch;
      for (let y = y0; y < Math.min(image.height, y0 + pitch - 2); y++) for (let x = left; x <= right && x < image.width; x++) put(image, x, y, body, x < left + 3 || x > right - 3 ? 0.7 : 1);
      const dotY = y0 + Math.round(pitch / 2);
      for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) put(image, x + dx, dotY + dy, dot);
      for (let x = left; x <= right && x < image.width; x++) put(image, x, y0 + pitch - 2, seam);
    }
  }
  function paintPair(image: Img, leftWidth: number, rightWidth: number, gapWidth: number) {
    const left = 260, top = 152, pitch = 10;
    paintStack(image, 10, left, top, pitch, leftWidth, RED, [246, 244, 236]);
    paintStack(image, 10, left + leftWidth + gapWidth, top, pitch, rightWidth, RED, [246, 244, 236]);
  }
  function counts(stacks: readonly { rawCount: number }[]) {
    return stacks.map(stack => stack.rawCount).sort((left, right) => left - right);
  }
  it('keeps same-family stacks separate across a detected background gap', () => {
    for (const gapWidth of [10, 14, 18]) {
      const control = scene(1100, 760);
      paintPair(control, 200, 200, gapWidth);
      const controlStacks = analyzeChipPixels(control.rgba, control.width, control.height);
      expect(controlStacks, `gap=${gapWidth}`).toHaveLength(2);
      expect(counts(controlStacks), `gap=${gapWidth}`).toEqual([10, 10]);

      for (const strayWidth of [1, 2]) {
        const stray = scene(1100, 760);
        paintPair(stray, 200, 200, gapWidth);
        for (let y = 152; y < 252; y++) for (let x = 260 + 200 + Math.floor((gapWidth - strayWidth) / 2); x < 260 + 200 + Math.floor((gapWidth - strayWidth) / 2) + strayWidth; x++) put(stray, x, y, [100, 100, 100]);
        const strayStacks = analyzeChipPixels(stray.rgba, stray.width, stray.height);
        expect(strayStacks, `gap=${gapWidth} stray=${strayWidth}`).toHaveLength(2);
        expect(counts(strayStacks), `gap=${gapWidth} stray=${strayWidth}`).toEqual([10, 10]);
      }

      for (const tint of [5, 10]) {
        const tinted = scene(1100, 760);
        paintPair(tinted, 200, 200, gapWidth);
        for (let y = 152; y < 252; y++) for (let x = 460; x < 460 + gapWidth; x++) put(tinted, x, y, [FELT[0] + tint, FELT[1] + tint, FELT[2] + tint]);
        const tintedStacks = analyzeChipPixels(tinted.rgba, tinted.width, tinted.height);
        expect(tintedStacks, `gap=${gapWidth} tint=${tint}`).toHaveLength(2);
        expect(counts(tintedStacks), `gap=${gapWidth} tint=${tint}`).toEqual([10, 10]);
      }
    }
  });
  it('never prefills a narrow rim-joined same-color pair as one payable stack', () => {
    for (const rim of [WHITE, [70, 20, 26] as [number, number, number]]) {
      for (const [leftWidth, rightWidth] of [[40, 300], [60, 300], [60, 340], [300, 60], [120, 520], [520, 120]] as const) {
        const image = scene(1100, 760);
        paintPair(image, leftWidth, rightWidth, 4);
        for (let y = 152; y < 252; y++) for (let x = 260 + leftWidth; x < 260 + leftWidth + 4; x++) put(image, x, y, rim);
        const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
        const label = `widths=${leftWidth}/${rightWidth} rim=${rim.join(',')}`;
        expect(stacks.length, label).toBeGreaterThanOrEqual(1);
        if (stacks.length === 1) {
          expect(stacks[0]!.flags, label).toContain('unseparated');
          expect(stacks[0]!.confidence, label).toBe('low');
          const lines = linesFromDetections(stacks, 'USD');
          expect(lines.every(line => Boolean(line.countError)), label).toBe(true);
        } else {
          expect(stacks, label).toHaveLength(2);
          expect(counts(stacks), label).toEqual([10, 10]);
        }
      }
    }
  });
});

describe('photo cash-out narrow stripes and cylinder shading', () => {
  type Img = { rgba: Uint8ClampedArray; width: number; height: number };
  const RED: [number, number, number] = [196, 46, 58];
  const WHITE: [number, number, number] = [241, 239, 233];
  const FELT: [number, number, number] = [24, 32, 28];
  function scene(width: number, height: number): Img {
    const image = { rgba: new Uint8ClampedArray(width * height * 4), width, height };
    for (let index = 0; index < width * height; index++) {
      image.rgba[index * 4] = FELT[0]; image.rgba[index * 4 + 1] = FELT[1]; image.rgba[index * 4 + 2] = FELT[2]; image.rgba[index * 4 + 3] = 255;
    }
    return image;
  }
  function put(image: Img, x: number, y: number, color: readonly [number, number, number], scale = 1) {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const offset = (y * image.width + x) * 4;
    image.rgba[offset] = color[0] * scale; image.rgba[offset + 1] = color[1] * scale; image.rgba[offset + 2] = color[2] * scale; image.rgba[offset + 3] = 255;
  }
  function paintStack(image: Img, chips: number, left: number, top: number, pitch: number, width: number, body: readonly [number, number, number], dot: readonly [number, number, number]) {
    const right = left + width - 1;
    for (let chip = 0; chip < chips; chip++) {
      const y0 = top + chip * pitch;
      for (let y = y0; y < Math.min(image.height, y0 + pitch - 2); y++) for (let x = left; x <= right && x < image.width; x++) put(image, x, y, body, x < left + 3 || x > right - 3 ? 0.7 : 1);
      const dotY = y0 + Math.round(pitch / 2);
      for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) put(image, x + dx, dotY + dy, dot);
      for (let x = left; x <= right && x < image.width; x++) put(image, x, y0 + pitch - 2, body, 0.35);
    }
  }
  function paintCylinder(image: Img, chips: number, left: number, top: number, pitch: number, width: number, body: readonly [number, number, number], dot: readonly [number, number, number]) {
    const right = left + width - 1;
    const shade = (x: number) => 0.5 + 0.5 * Math.sin(Math.PI * (width > 1 ? (x - left) / (width - 1) : 0.5));
    for (let chip = 0; chip < chips; chip++) {
      const y0 = top + chip * pitch;
      for (let y = y0; y < Math.min(image.height, y0 + pitch); y++) for (let x = left; x <= right && x < image.width; x++) put(image, x, y, body, shade(x));
      const dotY = y0 + Math.round(pitch / 2);
      for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) put(image, x + dx, dotY + dy, dot, shade(x + dx));
      for (let x = left; x <= right && x < image.width; x++) put(image, x, y0 + pitch - 1, body, 0.35 * shade(x));
    }
  }
  it('keeps a narrow solid stripe on one white stack as one non-payable region', () => {
    for (const stripeWidth of [4, 5, 6, 8, 9, 10, 12]) {
      const image = scene(1100, 760);
      paintStack(image, 12, 300, 152, 12, 220, WHITE, [70, 68, 64]);
      const stripeStart = 300 + Math.floor((220 - stripeWidth) / 2);
      for (let y = 152; y < 152 + 12 * 12; y++) for (let x = stripeStart; x < stripeStart + stripeWidth; x++) put(image, x, y, [60, 60, 60]);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      const label = `stripe=${stripeWidth}`;
      expect(stacks, label).toHaveLength(1);
      expect(stacks[0]!.confidence, label).toBe('low');
      expect(stacks[0]!.flags, label).toContain('unseparated');
    }
  });
  it('keeps separate stacks apart across a felt gap with scattered stray columns', () => {
    const image = scene(1100, 760);
    paintStack(image, 10, 260, 152, 10, 200, RED, [246, 244, 236]);
    paintStack(image, 10, 476, 152, 10, 200, RED, [246, 244, 236]);
    for (const offset of [2, 6, 10, 13]) for (let dx = 0; dx < 2; dx++) for (let y = 152; y < 252; y++) put(image, 460 + offset + dx, y, [100, 100, 100]);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(2);
    expect(stacks.map(stack => stack.rawCount).sort((left, right) => left - right)).toEqual([10, 10]);
  });
  it('does not treat cylindrical shading on one isolated stack as a seam', () => {
    for (const [body, dot] of [[WHITE, [70, 68, 64] as [number, number, number]], [RED, [246, 244, 236] as [number, number, number]]] as const) {
      for (const width of [100, 160, 220]) {
        const image = scene(1100, 760);
        paintCylinder(image, 10, 300, 152, 12, width, body, dot);
        const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
        const label = `width=${width} body=${body.join(',')}`;
        expect(stacks, label).toHaveLength(1);
        expect(stacks[0]!.confidence, label).toBe('medium');
        expect(stacks[0]!.flags, label).toEqual([]);
      }
    }
  });
});

describe('photo cash-out mid-stack covers', () => {
  type Img = { rgba: Uint8ClampedArray; width: number; height: number };
  const RED: [number, number, number] = [196, 46, 58];
  const FELT: [number, number, number] = [24, 32, 28];
  function scene(width: number, height: number): Img {
    const image = { rgba: new Uint8ClampedArray(width * height * 4), width, height };
    for (let index = 0; index < width * height; index++) {
      image.rgba[index * 4] = FELT[0]; image.rgba[index * 4 + 1] = FELT[1]; image.rgba[index * 4 + 2] = FELT[2]; image.rgba[index * 4 + 3] = 255;
    }
    return image;
  }
  function put(image: Img, x: number, y: number, color: readonly [number, number, number], scale = 1) {
    if (x < 0 || y < 0 || x >= image.width || y >= image.height) return;
    const offset = (y * image.width + x) * 4;
    image.rgba[offset] = color[0] * scale; image.rgba[offset + 1] = color[1] * scale; image.rgba[offset + 2] = color[2] * scale; image.rgba[offset + 3] = 255;
  }
  function paintStack(image: Img, chips: number, left: number, top: number, pitch: number, width: number) {
    const right = left + width - 1;
    for (let chip = 0; chip < chips; chip++) {
      const y0 = top + chip * pitch;
      for (let y = y0; y < Math.min(image.height, y0 + pitch - 2); y++) for (let x = left; x <= right && x < image.width; x++) put(image, x, y, RED, x < left + 3 || x > right - 3 ? 0.7 : 1);
      const dotY = y0 + Math.round(pitch / 2);
      for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) put(image, x + dx, dotY + dy, [246, 244, 236]);
      for (let x = left; x <= right && x < image.width; x++) put(image, x, y0 + pitch - 2, RED, 0.35);
    }
  }
  function frame(canvasWidth: number, pitch: number, width: number, hiddenChips: number, coverWidth: number | 'full', color: readonly [number, number, number], height = 40 + 20 * pitch + 60) {
    const image = scene(canvasWidth, height);
    const left = Math.round((canvasWidth - width) / 2);
    paintStack(image, 20, left, 40, pitch, width);
    const coverTop = 40 + 6 * pitch, coverHeight = hiddenChips * pitch;
    const coverLeft = coverWidth === 'full' ? 0 : left + Math.max(0, Math.round((width - coverWidth) / 2));
    const coverRight = coverWidth === 'full' ? canvasWidth - 1 : coverLeft + coverWidth - 1;
    for (let y = coverTop; y < coverTop + coverHeight && y < height; y++) for (let x = coverLeft; x <= coverRight; x++) put(image, x, y, color);
    return image;
  }
  function expectUnresolved(image: Img, label: string) {
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    for (const stack of stacks) {
      expect(stack.flags, label).toContain('occluded');
      expect(stack.confidence, label).toBe('low');
    }
    for (const line of linesFromDetections(stacks, 'USD')) {
      expect(line.count, label).toBe(0);
      expect(line.countText, label).toBe('');
      expect(line.countError, label).not.toBeNull();
    }
    return stacks;
  }
  it('flags the reproduced 520x260 full-width cover instead of prefilling six chips', () => {
    const image = frame(520, 8, 240, 8, 'full', [82, 84, 88]);
    expect(image.height).toBe(260);
    expect(expectUnresolved(image, 'adv-a2 F3').length).toBeGreaterThan(0);
  });
  it('flags the probe7 380x300 full-width covers instead of prefilling six chips', () => {
    for (const color of [[82, 84, 88], [214, 164, 132], [120, 90, 70]] as [number, number, number][]) {
      expect(expectUnresolved(frame(380, 10, 120, 8, 'full', color), `probe7 ${color.join(',')}`).length).toBeGreaterThan(0);
    }
  });
  it('flags a cover whose lower visible run touches the frame bottom', () => {
    const image = frame(520, 10, 240, 8, 'full', [82, 84, 88], 40 + 20 * 10 - 1);
    expect(image.height).toBe(239);
    expect(expectUnresolved(image, 'bottom touch').length).toBeGreaterThan(0);
  });
  it('keeps a clear control stack clean and exact', () => {
    const image = scene(520, 260);
    paintStack(image, 20, 140, 40, 8, 240);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.rawCount).toBe(20);
    expect(stacks[0]!.confidence).toBe('medium');
    expect(stacks[0]!.flags).toEqual([]);
  });
  it('never prefills a clean count through a mid-stack cover', () => {
    const colors: [string, [number, number, number]][] = [
      ['gray', [82, 84, 88]], ['hand', [214, 164, 132]], ['brown', [120, 90, 70]], ['felt', [26, 34, 30]], ['blue', [40, 90, 200]],
    ];
    for (const [name, color] of colors) {
      for (const coverWidth of [96, 240, 300, 'full' as const]) {
        expectUnresolved(frame(520, 8, 240, 8, coverWidth, color), `${name} width=${coverWidth}`);
      }
    }
    for (const hidden of [4, 6, 10, 12]) expectUnresolved(frame(520, 8, 240, hidden, 'full', [82, 84, 88]), `hidden=${hidden}`);
    for (const pitch of [6, 10, 12]) expectUnresolved(frame(520, pitch, 240, 8, 'full', [82, 84, 88]), `pitch=${pitch}`);
    for (const width of [120, 240]) expectUnresolved(frame(width < 200 ? 380 : 520, 8, width, 8, 'full', [82, 84, 88]), `width=${width}`);
  });
});

describe('photo cash-out single-stack evidence', () => {
  const red: readonly [number, number, number] = [176, 46, 52];
  const build = (width: number, height: number) => {
    const image = syntheticScene(width, height);
    return { image, paint: (chips: number, left: number, top: number, chipHeight: number, bodyWidth: number) => paintSeamStack(image, chips, left, top, chipHeight, bodyWidth, red) };
  };
  const payable = (image: { rgba: Uint8ClampedArray; width: number; height: number }) => {
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    const lines = linesFromDetections(stacks, 'USD');
    return { stacks, lines };
  };

  it('flags staggered same-colour stacks as an unsupported single region', () => {
    const { image, paint } = build(380, 300);
    paint(12, 100, 60, 12, 119);
    paint(6, 150, 156, 12, 119);
    const { stacks, lines } = payable(image);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.flags).toContain('unseparated');
    expect(stacks[0]!.confidence).toBe('low');
    expect(lines[0]!.count).toBe(0);
    expect(lines[0]!.countText).toBe('');
    expect(lines[0]!.countError).toBeTruthy();
  });

  it('flags staggered pairs across varied offsets, heights and narrow foregrounds', () => {
    for (const [backChips, backLeft, backTop, frontChips, frontLeft, frontTop, frontWidth] of [
      [12, 100, 60, 6, 150, 156, 119],
      [12, 100, 60, 6, 150, 156, 55],
      [10, 90, 80, 5, 130, 150, 100],
      [15, 120, 40, 8, 170, 140, 130],
      [20, 80, 30, 10, 160, 170, 150],
    ] as const) {
      const { image, paint } = build(420, 340);
      paint(backChips, backLeft, backTop, 10, 79);
      paint(frontChips, frontLeft, frontTop, 10, frontWidth);
      const { stacks, lines } = payable(image);
      expect(stacks.length, `staggered ${backChips}/${frontChips}`).toBeGreaterThanOrEqual(1);
      const sole = stacks.length === 1 ? stacks[0]! : null;
      if (sole) expect(sole.flags.some(flag => flag === 'unseparated' || flag === 'occluded'), `staggered ${backChips}/${frontChips} flagged`).toBe(true);
      for (const [index, line] of lines.entries()) {
        expect(line.count, `staggered ${backChips}/${frontChips} line ${index}`).toBe(0);
        expect(line.countText, `staggered ${backChips}/${frontChips} line ${index}`).toBe('');
        expect(line.countError, `staggered ${backChips}/${frontChips} line ${index}`).toBeTruthy();
      }
    }
  });

  it('keeps a clear isolated stack clean and payable', () => {
    const { image, paint } = build(380, 300);
    paint(12, 100, 60, 12, 119);
    const { stacks, lines } = payable(image);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.rawCount).toBe(12);
    expect(stacks[0]!.flags).not.toContain('unseparated');
    expect(stacks[0]!.flags).not.toContain('occluded');
    expect(stacks[0]!.confidence).toBe('medium');
    expect(lines[0]!.count).toBe(0);
    expect(lines[0]!.countText).toBe('');
    expect(lines[0]!.countError).toBe('Enter the chip count for this stack.');
  });

  it('keeps two felt-separated stacks separate and payable', () => {
    const { image, paint } = build(460, 320);
    paint(10, 60, 120, 10, 99);
    paint(10, 260, 120, 10, 99);
    const { stacks, lines } = payable(image);
    expect(stacks).toHaveLength(2);
    for (const stack of stacks) {
      expect(stack.flags).not.toContain('unseparated');
      expect(stack.rawCount).toBe(10);
    }
    expect(lines.map(line => line.countText)).toEqual(['', '']);
    expect(lines.map(line => line.count)).toEqual([0, 0]);
    expect(lines.every(line => line.countError === 'Enter the chip count for this stack.')).toBe(true);
  });
});

describe('photo cash-out native-scale layer counts', () => {
  it('counts five native-scale chips without inventing a boundary layer', () => {
    for (const width of [300, 320, 340, 360, 380]) {
      const image = syntheticDownscaledStack(5, width, 175, 5, width - 220);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      expect(stacks, `width ${width}`).toHaveLength(1);
      expect(stacks[0]!.rawCount, `width ${width}`).toBe(5);
    }
  });

  it('never presents a heavily shrunken 20-chip stack as a supported four-chip suggestion', () => {
    const image = syntheticDownscaledStack(20, 2400, 768, 8, 300);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks.length).toBeGreaterThan(0);
    expect(stacks.filter(stack => stack.rawCount === 4 && stack.confidence !== 'low' && stack.flags.length === 0)).toEqual([]);
  });
});

function whiteLayerStack(width: number, height: number, chips: number, chipHeight: number, bodyWidth: number, top: number, dotEvery: number) {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { rgba[i * 4] = 24; rgba[i * 4 + 1] = 32; rgba[i * 4 + 2] = 28; rgba[i * 4 + 3] = 255; }
  const left = Math.round((width - bodyWidth) / 2);
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * chipHeight;
    for (let y = y0; y < Math.min(height, y0 + chipHeight - 1); y++) for (let x = left; x <= left + bodyWidth && x < width; x++) {
      const i = (y * width + x) * 4;
      const edge = x < left + 3 || x > left + bodyWidth - 3;
      rgba[i] = edge ? 161 : 230; rgba[i + 1] = edge ? 160 : 228; rgba[i + 2] = edge ? 155 : 222;
    }
    const seamY = y0 + chipHeight - 1;
    if (seamY < height) for (let x = left; x <= left + bodyWidth && x < width; x++) { const i = (seamY * width + x) * 4; rgba[i] = 60; rgba[i + 1] = 58; rgba[i + 2] = 54; }
    if (chip % dotEvery === 0) {
      const dotY = y0 + Math.floor(chipHeight / 2);
      for (let x = left + 8; x <= left + bodyWidth - 8 && x < width; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) {
        const y = dotY + dy; if (y < 0 || y >= height) continue;
        const i = (y * width + x + dx) * 4; rgba[i] = 70; rgba[i + 1] = 70; rgba[i + 2] = 70;
      }
    }
  }
  return { rgba, width, height };
}

describe('photo cash-out downscaled harmonic layers', () => {
  const harmonicCases: [string, number, number, number, number, number, number][] = [
    ['saved 1042x309 37x7 alternating dots', 1042, 309, 37, 7, 200, 2],
    ['1042x309 30x7 alternating dots', 1042, 309, 30, 7, 200, 2],
    ['1042x309 25x9 alternating dots', 1042, 309, 25, 9, 200, 2],
    ['1280x400 37x8 alternating dots', 1280, 400, 37, 8, 240, 2],
    ['1400x400 30x9 alternating dots', 1400, 400, 30, 9, 260, 2],
    ['1280x320 40x6 alternating dots', 1280, 320, 40, 6, 256, 2],
    ['1600x309 25x9 alternating dots', 1600, 309, 25, 9, 320, 2],
    ['1600x309 20x10 alternating dots', 1600, 309, 20, 10, 320, 2],
    ['1920x309 30x7 every-third dots', 1920, 309, 30, 7, 384, 3],
    ['1920x376 37x8 every-third dots', 1920, 376, 37, 8, 384, 3],
  ];

  it('never returns an unflagged supported undercount for downscaled alternating-dot harmonics', () => {
    for (const [label, width, height, chips, chipHeight, bodyWidth, dotEvery] of harmonicCases) {
      const image = whiteLayerStack(width, height, chips, chipHeight, bodyWidth, 40, dotEvery);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      for (const stack of stacks) {
        expect(stack.confidence, label).toBe('low');
        expect(stack.flags, label).toContain('pitch_mismatch');
      }
      const lines = linesFromDetections(stacks, 'USD');
      for (const line of lines) {
        expect(line.count, label).toBe(0);
        expect(line.countText, label).toBe('');
        expect(line.countError ?? '', label).not.toBe('');
      }
    }
  });

  it('keeps a clear downscaled stack usable when the fundamental pitch resolves', () => {
    const image = whiteLayerStack(1280, 400, 37, 8, 240, 40, 1);
    const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
    expect(stacks).toHaveLength(1);
    expect(stacks[0]!.rawCount).toBe(37);
    expect(stacks[0]!.flags).not.toContain('pitch_mismatch');
    expect(stacks[0]!.confidence).not.toBe('low');
    const lines = linesFromDetections(stacks, 'USD');
    expect(lines[0]!.count).toBe(0);
    expect(lines[0]!.countError).toBe('Enter the chip count for this stack.');
  });
});

type RimColor = readonly [number, number, number];
function rimScene() {
  const width = 1100, height = 760;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) { rgba[i * 4] = 24; rgba[i * 4 + 1] = 32; rgba[i * 4 + 2] = 28; rgba[i * 4 + 3] = 255; }
  return { rgba, width, height };
}
function paintRimStack(image: { rgba: Uint8ClampedArray; width: number; height: number }, left: number, top: number, pitch: number, width: number, chips: number) {
  const right = left + width - 1;
  for (let chip = 0; chip < chips; chip++) {
    const y0 = top + chip * pitch;
    for (let y = y0; y < y0 + pitch - 2; y++) for (let x = left; x <= right; x++) {
      const offset = (y * image.width + x) * 4;
      image.rgba[offset] = 196; image.rgba[offset + 1] = 46; image.rgba[offset + 2] = 58; image.rgba[offset + 3] = 255;
    }
    for (let x = left; x <= right; x++) {
      const offset = ((y0 + pitch - 2) * image.width + x) * 4;
      image.rgba[offset] = 69; image.rgba[offset + 1] = 16; image.rgba[offset + 2] = 20; image.rgba[offset + 3] = 255;
    }
    const dotY = y0 + Math.round(pitch / 2);
    for (let x = left + 8; x <= right - 8; x += 14) for (let dy = -2; dy <= 2; dy++) for (let dx = 0; dx <= 2; dx++) {
      const offset = ((dotY + dy) * image.width + x + dx) * 4;
      image.rgba[offset] = 246; image.rgba[offset + 1] = 244; image.rgba[offset + 2] = 236; image.rgba[offset + 3] = 255;
    }
  }
}
function touchingRimScene(seamWidth: number, drift: number, color: RimColor, gap = 0) {
  const image = rimScene();
  const left = 260, body = 200, pitch = 10, chips = 10, top = 152;
  paintRimStack(image, left, top, pitch, body, chips);
  paintRimStack(image, left + body + gap, top, pitch, body, chips);
  const stackHeight = chips * pitch;
  for (let y = top; y < top + stackHeight; y++) {
    const center = left + body + gap + Math.round((y - top) * (drift / stackHeight) - drift / 2);
    for (let x = center; x < center + seamWidth; x++) {
      const offset = (y * image.width + x) * 4;
      image.rgba[offset] = color[0]; image.rgba[offset + 1] = color[1]; image.rgba[offset + 2] = color[2]; image.rgba[offset + 3] = 255;
    }
  }
  return image;
}

describe('photo cash-out slanted rim joins', () => {
  const bright: RimColor = [241, 239, 233];
  const dark: RimColor = [52, 18, 22];

  it('flags thin bright or dark interior joins that drift across rows in either direction', () => {
    const cases: [string, number, number, RimColor][] = [];
    for (const seamWidth of [1, 2, 3, 4]) for (const drift of [5, -5, 8, -8, 2, -2]) cases.push([`bright ${seamWidth}px drift ${drift}`, seamWidth, drift, bright]);
    for (const seamWidth of [1, 2, 3, 4]) for (const drift of [5, -5]) cases.push([`dark ${seamWidth}px drift ${drift}`, seamWidth, drift, dark]);
    for (const [label, seamWidth, drift, color] of cases) {
      const image = touchingRimScene(seamWidth, drift, color);
      const stacks = analyzeChipPixels(image.rgba, image.width, image.height);
      expect(stacks.length, label).toBeGreaterThan(0);
      for (const stack of stacks) {
        expect(stack.confidence, label).toBe('low');
        expect(stack.flags, label).toContain('unseparated');
      }
      const lines = linesFromDetections(stacks, 'USD');
      for (const line of lines) {
        expect(line.count, label).toBe(0);
        expect(line.countText, label).toBe('');
        expect(line.countError ?? '', label).not.toBe('');
      }
    }
  });

  it('keeps a single wide dotted stack and separated stacks supported', () => {
    const single = rimScene();
    paintRimStack(single, 260, 152, 10, 400, 10);
    const singleStacks = analyzeChipPixels(single.rgba, single.width, single.height);
    expect(singleStacks).toHaveLength(1);
    expect(singleStacks[0]!.rawCount).toBe(10);
    expect(singleStacks[0]!.confidence).toBe('medium');
    expect(singleStacks[0]!.flags).toEqual([]);
    const separated = touchingRimScene(2, 5, bright, 8);
    const separatedStacks = analyzeChipPixels(separated.rgba, separated.width, separated.height);
    expect(separatedStacks).toHaveLength(2);
    for (const stack of separatedStacks) {
      expect(stack.rawCount).toBe(10);
      expect(stack.confidence).toBe('medium');
      expect(stack.flags).not.toContain('unseparated');
    }
  });
});
