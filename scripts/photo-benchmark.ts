#!/usr/bin/env -S pnpm exec tsx
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { analyzeChipPixels, type AnalyzeOptions } from '../src/client/photo-cashout/vision';
import { linesFromDetections, type DetectedStack } from '../src/domain/photo-cashout';

type GtStack = { color: string; position: string; count: number };
type GtPhoto = { id: string; file: string; category: string; has_occlusion: boolean; countable_stacks: GtStack[]; occluded_stacks: GtStack[] };
type GtHoldout = { id: string; file: string; reason: string };

const gtPath = process.env.PB_PHOTO_GT ?? '';
const root = gtPath ? dirname(gtPath) : '';
const sizes = [null, 1400, 1000, 800, 600] as const;
const lightings = [
  { id: 'original', factor: 1, offset: 0 },
  { id: 'dimmer_-25', factor: 0.75, offset: 0 },
  { id: 'brighter_+20', factor: 1.2, offset: 0 },
  { id: 'low_contrast_0.75', factor: 0.75, offset: 32 },
] as const;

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

function decodePhoto(work: string, file: string) {
  const source = join(root, file);
  if (!existsSync(source)) throw new Error(`Missing photo fixture: ${source}`);
  const target = join(work, `${file.replace(/\W/g, '_')}.png`);
  if (!target.endsWith('.png') || !existsSync(target)) {
    const result = spawnSync('sips', ['-s', 'format', 'png', source, '--out', target], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`Could not decode ${file}: ${result.stderr || result.stdout}`);
  }
  return decodePng(readFileSync(target));
}

function resize(image: { rgba: Uint8ClampedArray; width: number; height: number }, limit: number) {
  const scale = Math.min(1, limit / Math.max(image.width, image.height));
  if (scale >= 1) return image;
  const outWidth = Math.max(1, Math.round(image.width * scale));
  const outHeight = Math.max(1, Math.round(image.height * scale));
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  const xRatio = image.width / outWidth;
  const yRatio = image.height / outHeight;
  for (let y = 0; y < outHeight; y++) {
    const y0 = Math.floor(y * yRatio);
    const y1 = Math.max(y0 + 1, Math.min(image.height, Math.ceil((y + 1) * yRatio)));
    for (let x = 0; x < outWidth; x++) {
      const x0 = Math.floor(x * xRatio);
      const x1 = Math.max(x0 + 1, Math.min(image.width, Math.ceil((x + 1) * xRatio)));
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const offset = (sy * image.width + sx) * 4;
          r += image.rgba[offset]!; g += image.rgba[offset + 1]!; b += image.rgba[offset + 2]!;
          n++;
        }
      }
      const offset = (y * outWidth + x) * 4;
      out[offset] = r / n; out[offset + 1] = g / n; out[offset + 2] = b / n; out[offset + 3] = 255;
    }
  }
  return { rgba: out, width: outWidth, height: outHeight };
}

function light(image: { rgba: Uint8ClampedArray; width: number; height: number }, factor: number, offset: number) {
  if (factor === 1 && offset === 0) return image;
  const rgba = new Uint8ClampedArray(image.rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = image.rgba[i]! * factor + offset;
    rgba[i + 1] = image.rgba[i + 1]! * factor + offset;
    rgba[i + 2] = image.rgba[i + 2]! * factor + offset;
    rgba[i + 3] = image.rgba[i + 3]!;
  }
  return { rgba, width: image.width, height: image.height };
}

function analyze(image: { rgba: Uint8ClampedArray; width: number; height: number }, options: AnalyzeOptions = {}) {
  return analyzeChipPixels(image.rgba, image.width, image.height, options);
}

function averageColor(stacks: DetectedStack[], color: string) {
  return stacks.filter(stack => stack.colorFamily === color).sort((a, b) => a.bbox.x - b.bbox.x);
}

function evaluate(stacks: DetectedStack[], photo: GtPhoto) {
  const used = new Set<DetectedStack>();
  const lines = linesFromDetections(stacks, 'USD');
  const payableOf = (stack: DetectedStack) => {
    const index = stacks.indexOf(stack);
    return index >= 0 && lines[index]?.countText !== '';
  };
  const perStack: { position: string; color: string; expected: number; detected: number | null; matched: boolean; exact: boolean; error: number; confidence: string | null; payable: boolean }[] = [];
  for (const gt of photo.countable_stacks) {
    const pool = averageColor(stacks, gt.color).filter(candidate => !used.has(candidate));
    const match = pool[0] ?? null;
    if (match) used.add(match);
    const error = match ? Math.abs(match.rawCount - gt.count) : 0;
    perStack.push({ position: gt.position, color: gt.color, expected: gt.count, detected: match?.rawCount ?? null, matched: Boolean(match), exact: Boolean(match) && error === 0, error, confidence: match?.confidence ?? null, payable: match ? payableOf(match) : false });
  }
  const matched = perStack.filter(stack => stack.matched);
  const exact = perStack.filter(stack => stack.exact);
  const wrong = matched.filter(stack => !stack.exact);
  return {
    stacks: perStack,
    detected: stacks.length,
    extras: stacks.length - matched.length,
    coverage: photo.countable_stacks.length ? matched.length / photo.countable_stacks.length : 0,
    exactRate: photo.countable_stacks.length ? exact.length / photo.countable_stacks.length : 0,
    wrongEstimates: wrong.length,
    payableWrongEstimates: wrong.filter(stack => stack.payable).length,
    mae: matched.length ? matched.reduce((total, stack) => total + stack.error, 0) / matched.length : null,
    abstained: matched.length === 0,
  };
}

function summarize(rows: ReturnType<typeof evaluate>[]) {
  const stacks = rows.reduce((total, row) => total + row.stacks.length, 0);
  const matched = rows.reduce((total, row) => total + row.stacks.filter(stack => stack.matched).length, 0);
  const exact = rows.reduce((total, row) => total + row.stacks.filter(stack => stack.exact).length, 0);
  const wrong = rows.reduce((total, row) => total + row.stacks.filter(stack => stack.matched && !stack.exact).length, 0);
  const error = rows.reduce((total, row) => total + row.stacks.filter(stack => stack.matched).reduce((sum, stack) => sum + stack.error, 0), 0);
  return {
    runs: rows.length,
    stacks,
    coverageRate: stacks ? matched / stacks : 0,
    exactCountRate: stacks ? exact / stacks : 0,
    wrongEstimates: wrong,
    payableWrongEstimates: rows.reduce((total, row) => total + row.stacks.filter(stack => stack.matched && !stack.exact && stack.payable).length, 0),
    mae: matched ? error / matched : null,
    frameAbstentions: rows.filter(row => row.abstained).length,
  };
}

function main() {
  if (!gtPath || !existsSync(gtPath)) throw new Error(gtPath ? `Missing ground truth: ${gtPath}` : 'Set PB_PHOTO_GT to benchmark_ground_truth.json before running photo-benchmark.');
  const groundTruth = JSON.parse(readFileSync(gtPath, 'utf8')) as { countable_photos: GtPhoto[]; unreliable_holdouts: GtHoldout[] };
  const work = mkdtempSync(join(tmpdir(), 'pb-photo-bench-'));
  const report = { generated_at: new Date().toISOString(), ground_truth: gtPath, lightings: lightings.map(entry => entry.id), sizes: sizes.map(size => size ?? 'native'), countable: [] as unknown[], holdouts: [] as unknown[], summary: null as unknown };
  const base = new Map<string, { rgba: Uint8ClampedArray; width: number; height: number }>();
  try {
    for (const photo of groundTruth.countable_photos) base.set(photo.id, decodePhoto(work, photo.file));
    for (const photo of groundTruth.countable_photos) {
      const native = base.get(photo.id)!;
      const cells: unknown[] = [];
      const rows: ReturnType<typeof evaluate>[] = [];
      for (const size of sizes) {
        const resized = size ? resize(native, size) : native;
        for (const lighting of lightings) {
          const stacks = analyze(light(resized, lighting.factor, lighting.offset));
          const result = evaluate(stacks, photo);
          rows.push(result);
          cells.push({ size: size ?? 'native', lighting: lighting.id, detected: result.detected, extras: result.extras, coverage: Number(result.coverage.toFixed(3)), exact_rate: Number(result.exactRate.toFixed(3)), wrong_estimates: result.wrongEstimates, payable_wrong_estimates: result.payableWrongEstimates, abstained: result.abstained, stacks: result.stacks, flags: stacks.flatMap(stack => [...new Set(stack.flags)]) });
        }
      }
      report.countable.push({ id: photo.id, category: photo.category, has_occlusion: photo.has_occlusion, ground_truth: photo.countable_stacks, summary: summarize(rows), cells });
    }
    for (const photo of groundTruth.unreliable_holdouts) {
      const image = decodePhoto(work, photo.file);
      const stacks = analyze(image);
      const confidences = { high: 0, medium: 0, low: 0 };
      for (const stack of stacks) confidences[stack.confidence]++;
      report.holdouts.push({ id: photo.id, reason: photo.reason, detected: stacks.length, confidences, flags: [...new Set(stacks.flatMap(stack => stack.flags))], counts: stacks.map(stack => ({ color: stack.colorFamily, count: stack.rawCount, confidence: stack.confidence })), abstained: stacks.length === 0, flagged: stacks.every(stack => stack.confidence !== 'high') });
    }
    const allRows = (report.countable as { cells: ReturnType<typeof evaluate>[] }[]).flatMap(photo => photo.cells);
    report.summary = summarize(allRows);
    const outDir = join(process.cwd(), 'evidence', 'bench');
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'photo-benchmark.json'), JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ summary: report.summary, countable: (report.countable as { id: string; summary: unknown }[]).map(photo => ({ id: photo.id, summary: photo.summary })), holdouts: report.holdouts }, null, 2));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main();
