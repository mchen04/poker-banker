import type { ColorFamily, DetectedStack, StackBox, StackConfidence, StackFlag } from '../../domain/photo-cashout.js';

export type AnalyzeOptions = { maxDimension?: number };
type Family = ColorFamily;
type Pixel = { r: number; g: number; b: number; lum: number; sat: number; v: number; hue: number };
type Clues = { bgLum: number; bg: [number, number, number] };
type Mask = { values: Uint8Array; families: Uint8Array; surfaces: Uint8Array };

const FAMILIES: Family[] = ['white', 'red', 'green', 'blue', 'black', 'yellow', 'mixed', 'unknown'];
export const MAX_DIMENSION = 960;
const FAMILY_INDEX: Record<Family, number> = { white: 0, red: 1, green: 2, blue: 3, black: 4, yellow: 5, mixed: 6, unknown: 7 };
const CHROMA: Family[] = ['red', 'green', 'blue', 'yellow'];

function hex(rgb: [number, number, number]): string {
  return `#${rgb.map(value => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')).join('')}`;
}

function boxOverlap(a: StackBox, b: StackBox) {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const intersection = width * height;
  const union = a.width * a.height + b.width * b.height - intersection;
  const smaller = Math.min(a.width * a.height, b.width * b.height);
  return { iou: union > 0 ? intersection / union : 0, containment: smaller > 0 ? intersection / smaller : 0 };
}

export function suppressDuplicates<T extends { area: number; stack: { bbox: StackBox } }>(items: readonly T[]): T[] {
  return items.filter((item, index) => !items.some((other, otherIndex) => {
    if (otherIndex === index) return false;
    if (other.area < item.area || (other.area === item.area && otherIndex > index)) return false;
    const overlap = boxOverlap(item.stack.bbox, other.stack.bbox);
    return overlap.iou >= 0.3 || overlap.containment >= 0.65;
  }));
}

function hueOf(r: number, g: number, b: number, max: number, delta: number): number {
  if (delta === 0) return 0;
  let hue: number;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  hue *= 60;
  return hue < 0 ? hue + 360 : hue;
}

function familyOf(max: number, delta: number, v: number, sat: number, hue: number): Family {
  if (v < 0.14) return 'black';
  if (v < 0.32 && sat < 0.28) return 'black';
  if (sat < 0.17) return v > 0.48 ? 'white' : 'unknown';
  if (hue < 20 || hue >= 342) return sat > 0.32 ? 'red' : 'white';
  if (hue >= 78 && hue < 168) return 'green';
  if (hue >= 200 && hue < 272) return 'blue';
  if (hue >= 24 && hue < 72) return sat > 0.78 && v > 0.45 ? 'yellow' : 'mixed';
  return 'mixed';
}

function classify(r: number, g: number, b: number): Family {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  return familyOf(max, delta, max / 255, max > 0 ? delta / max : 0, hueOf(r, g, b, max, delta));
}

function pixel(rgba: Uint8ClampedArray, offset: number): Pixel {
  const r = rgba[offset]!, g = rgba[offset + 1]!, b = rgba[offset + 2]!;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  return { r, g, b, lum: 0.2126 * r + 0.7152 * g + 0.0722 * b, sat: max > 0 ? (max - min) / max : 0, v: max / 255, hue: hueOf(r, g, b, max, max - min) };
}

function downscale(rgba: Uint8ClampedArray, width: number, height: number, limit: number) {
  const scale = Math.min(1, limit / Math.max(width, height));
  if (scale >= 1) return { rgba, width, height, scale: 1 };
  const outWidth = Math.max(1, Math.round(width * scale));
  const outHeight = Math.max(1, Math.round(height * scale));
  const out = new Uint8ClampedArray(outWidth * outHeight * 4);
  const xRatio = width / outWidth;
  const yRatio = height / outHeight;
  for (let y = 0; y < outHeight; y++) {
    const y0 = Math.floor(y * yRatio);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil((y + 1) * yRatio)));
    for (let x = 0; x < outWidth; x++) {
      const x0 = Math.floor(x * xRatio);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil((x + 1) * xRatio)));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const offset = (sy * width + sx) * 4;
          r += rgba[offset]!; g += rgba[offset + 1]!; b += rgba[offset + 2]!; a += rgba[offset + 3]!;
          n++;
        }
      }
      const offset = (y * outWidth + x) * 4;
      out[offset] = r / n; out[offset + 1] = g / n; out[offset + 2] = b / n; out[offset + 3] = a / n;
    }
  }
  return { rgba: out, width: outWidth, height: outHeight, scale };
}

function background(rgba: Uint8ClampedArray, width: number, height: number): Clues {
  const rs = new Uint32Array(256), gs = new Uint32Array(256), bs = new Uint32Array(256);
  const band = Math.max(1, Math.round(Math.min(width, height) * 0.02));
  let total = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x >= band && x < width - band && y >= band && y < height - band) continue;
      const offset = (y * width + x) * 4;
      rs[rgba[offset]!]!++; gs[rgba[offset + 1]!]!++; bs[rgba[offset + 2]!]!++;
      total++;
    }
  }
  const target = total >> 1;
  const median = (histogram: Uint32Array) => {
    if (!total) return 0;
    let running = 0;
    for (let value = 0; value < 256; value++) {
      running += histogram[value]!;
      if (running > target) return value;
    }
    return 255;
  };
  const r = median(rs), g = median(gs), b = median(bs);
  return { bgLum: 0.2126 * r + 0.7152 * g + 0.0722 * b, bg: [r, g, b] };
}

function gradientFloor(lum: Float32Array, width: number, height: number) {
  const histogram = new Uint32Array(256);
  let total = 0;
  for (let y = 2; y < height - 2; y += 2) {
    for (let x = 2; x < width - 2; x += 2) {
      const i = y * width + x;
      const value = Math.max(Math.abs(lum[i + width]! - lum[i - width]!), Math.abs(lum[i + 1]! - lum[i - 1]!));
      histogram[Math.min(255, Math.round(value))]!++;
      total++;
    }
  }
  let running = 0;
  for (let value = 0; value < 256; value++) {
    running += histogram[value]!;
    if (running >= total * 0.75) return Math.max(9, value * 1.2);
  }
  return 12;
}

function buildMask(rgba: Uint8ClampedArray, lum: Float32Array, width: number, height: number, clues: Clues): Mask {
  const values = new Uint8Array(width * height);
  const families = new Uint8Array(width * height);
  const surfaces = new Uint8Array(width * height);
  const floor = gradientFloor(lum, width, height);
  const bgFamily = classify(clues.bg[0], clues.bg[1], clues.bg[2]);
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const offset = i * 4;
      const r = rgba[offset]!, g = rgba[offset + 1]!, b = rgba[offset + 2]!;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      const delta = max - min;
      const sat = max > 0 ? delta / max : 0;
      const sampleLum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const family = familyOf(max, delta, max / 255, sat, hueOf(r, g, b, max, delta));
      families[i] = FAMILY_INDEX[family];
      const edge = Math.max(Math.abs(lum[i + width]! - lum[i - width]!), Math.abs(lum[i + 1]! - lum[i - 1]!));
      const chroma = (family === 'red' && sat > 0.42) || (family === 'green' && sat > 0.30) || (family === 'blue' && sat > 0.34);
      const neutralSurface = sat < 0.22 && ((sampleLum > clues.bgLum + 45 && sampleLum > 115) || (sampleLum < clues.bgLum - 55 && clues.bgLum > 90) || (family === 'black' && sampleLum < clues.bgLum - 40 && clues.bgLum > 80));
      const strongEdge = edge >= Math.max(floor, 9);
      const bgDistance = Math.abs(r - clues.bg[0]) + Math.abs(g - clues.bg[1]) + Math.abs(b - clues.bg[2]);
      const backgroundPixel = bgDistance < 44 && family === bgFamily && !strongEdge;
      if (!backgroundPixel && (chroma || neutralSurface || strongEdge)) values[i] = 1;
      if (!backgroundPixel && (chroma || neutralSurface)) surfaces[i] = 1;
    }
  }
  return { values, families, surfaces };
}

function smoothProfile(values: Float32Array, radius: number) {
  if (radius < 1) return values;
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) {
    let total = 0, count = 0;
    for (let k = Math.max(0, i - radius); k <= Math.min(values.length - 1, i + radius); k++) { total += values[k]!; count++; }
    out[i] = total / count;
  }
  return out;
}

function familyVotes(mask: Mask, width: number, x0: number, x1: number, y0: number, y1: number) {
  const counts = new Map<Family, number>();
  let total = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x;
      if (!mask.values[i]) continue;
      const family = FAMILIES[mask.families[i]!] ?? 'unknown';
      counts.set(family, (counts.get(family) ?? 0) + 1);
      total++;
    }
  }
  const sorted = [...counts.entries()].sort((left, right) => right[1] - left[1]);
  return { counts, total, sorted };
}

function colorSignature(rgba: Uint8ClampedArray, mask: Mask, width: number, x0: number, x1: number, y0: number, y1: number) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x;
      if (!mask.values[i]) continue;
      const offset = i * 4;
      r += rgba[offset]!; g += rgba[offset + 1]!; b += rgba[offset + 2]!; n++;
    }
  }
  if (!n) return { rgb: [0, 0, 0] as [number, number, number], lum: 0, sat: 0 };
  const rgb: [number, number, number] = [r / n, g / n, b / n];
  const max = Math.max(...rgb), min = Math.min(...rgb);
  return { rgb, lum: 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2], sat: max > 0 ? (max - min) / max : 0 };
}

function interiorStats(rgba: Uint8ClampedArray, mask: Mask, width: number, bg: [number, number, number], x0: number, x1: number, y0: number, y1: number) {
  const columns = x1 - x0 + 1, rows = y1 - y0 + 1;
  const darkColumns = new Uint32Array(Math.max(1, columns));
  let total = 0, masked = 0, foreground = 0, dark = 0, bright = 0, chroma = 0, black = 0, white = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * width + x;
      const offset = i * 4;
      const r = rgba[offset]!, g = rgba[offset + 1]!, b = rgba[offset + 2]!;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      const sat = max > 0 ? (max - min) / max : 0;
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      total++;
      if (mask.values[i]) masked++;
      const distance = Math.abs(r - bg[0]) + Math.abs(g - bg[1]) + Math.abs(b - bg[2]);
      if (distance < 40 && sat < 0.24) continue;
      foreground++;
      const family = classify(r, g, b);
      if (family === 'black') black++;
      else if (family === 'white') white++;
      else if (family !== 'unknown') chroma++;
      if (lum < 85) { dark++; darkColumns[x - x0]!++; }
      if (sat < 0.25 && lum > 145) bright++;
    }
  }
  let coveredColumns = 0;
  for (let column = 0; column < columns; column++) if (darkColumns[column]! >= rows * 0.25) coveredColumns++;
  const share = (value: number) => (foreground ? value / foreground : 0);
  return {
    maskedShare: total ? masked / total : 0,
    fillShare: total ? foreground / total : 0,
    darkShare: share(dark),
    darkColumnShare: columns ? coveredColumns / columns : 0,
    brightShare: share(bright),
    chromaShare: share(chroma),
    blackShare: share(black),
    whiteShare: share(white),
  };
}

function familyOfSignature(signature: { rgb: [number, number, number]; lum: number; sat: number }): Family {
  if (signature.lum < 38) return 'black';
  if (signature.sat < 0.22 && signature.lum > 130) return 'white';
  return classify(signature.rgb[0], signature.rgb[1], signature.rgb[2]);
}

function autocorrelationPitch(signal: Float32Array, from: number, to: number, minLag: number, maxLag: number) {
  const length = to - from + 1;
  if (length < minLag * 2 + 2) return { pitch: 0, strength: 0 };
  let mean = 0;
  for (let i = from; i <= to; i++) mean += signal[i]!;
  mean /= length;
  let variance = 0;
  for (let i = from; i <= to; i++) variance += (signal[i]! - mean) ** 2;
  if (variance <= 1e-6) return { pitch: 0, strength: 0 };
  let bestLag = 0, best = -1;
  const correlations = new Float32Array(Math.min(maxLag, length - 3) + 2);
  for (let lag = minLag; lag <= Math.min(maxLag, length - 3); lag++) {
    let sum = 0;
    for (let i = from; i + lag <= to; i++) sum += (signal[i]! - mean) * (signal[i + lag]! - mean);
    const value = sum / variance;
    correlations[lag] = value;
    if (value > best) { best = value; bestLag = lag; }
  }
  if (bestLag === 0 || best <= 0) return { pitch: 0, strength: 0 };
  for (let lag = minLag; lag < bestLag; lag++) {
    const value = correlations[lag] ?? 0;
    if (value < Math.max(0.45, best * 0.72)) continue;
    if (value < (correlations[lag - 1] ?? -1) || value < (correlations[lag + 1] ?? -1)) continue;
    bestLag = lag;
    best = value;
    break;
  }
  const before = correlations[bestLag - 1] ?? best;
  const after = correlations[bestLag + 1] ?? best;
  const denominator = before - 2 * best + after;
  const offset = denominator !== 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (before - after) / denominator)) : 0;
  return { pitch: bestLag + offset, strength: best };
}


function detectTopFaces(rgba: Uint8ClampedArray, mask: Mask, lum: Float32Array, bgLum: number, width: number, height: number) {
  const face = new Uint8Array(width * height);
  for (let i = 0; i < width * height; i++) {
    if (!mask.values[i]) continue;
    const sample = pixel(rgba, i * 4);
    const chromaticTop = sample.sat > 0.32 && sample.v > 0.45 && (sample.hue < 22 || sample.hue >= 340 || (sample.hue >= 78 && sample.hue < 170) || (sample.hue >= 200 && sample.hue < 272));
    const neutralTop = sample.sat < 0.16 && sample.v > 0.62 && sample.lum > bgLum + 18;
    if (chromaticTop || neutralTop) face[i] = 1;
  }
  const visited = new Uint8Array(width * height);
  const components: { x0: number; x1: number; y0: number; y1: number; area: number; cx: number; cy: number }[] = [];
  const minArea = Math.max(90, Math.round(width * height * 0.0004));
  for (let start = 0; start < width * height; start++) {
    if (!face[start] || visited[start]) continue;
    const stack = [start];
    visited[start] = 1;
    let x0 = start % width, x1 = x0, y0 = Math.floor(start / width), y1 = y0, area = 0, sumX = 0, sumY = 0;
    while (stack.length) {
      const i = stack.pop()!;
      const y = Math.floor(i / width), x = i - y * width;
      area++; sumX += x; sumY += y;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (const next of [i - 1, i + 1, i - width, i + width]) {
        if (next < 0 || next >= width * height || visited[next] || !face[next]) continue;
        if ((next === i - 1 && x === 0) || (next === i + 1 && x === width - 1)) continue;
        visited[next] = 1;
        stack.push(next);
      }
    }
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    if (area < minArea || w < 14 || h < 5 || w / h < 1.15 || area / (w * h) < 0.38) continue;
    components.push({ x0, x1, y0, y1, area, cx: sumX / area, cy: sumY / area });
  }
  return components.filter(component => component.area > minArea);
}

function peaksOf(signal: Float32Array, from: number, to: number, radius: number, floor: number) {
  const peaks: number[] = [];
  for (let y = from + 1; y <= to; y++) {
    const value = signal[y]!;
    if (value < floor) continue;
    let isPeak = true;
    for (let k = y - radius; k <= y + radius && k <= to; k++) {
      if (k < 0) continue;
      if (k !== y && signal[k]! > value + 1e-6) { isPeak = false; break; }
    }
    if (!isPeak) continue;
    if (peaks.length && y - peaks[peaks.length - 1]! < radius * 1.4) {
      if (value > signal[peaks[peaks.length - 1]!]!) peaks[peaks.length - 1] = y;
    } else peaks.push(y);
  }
  return peaks;
}

function interiorSeam(lum: Float32Array, width: number, x0: number, x1: number, top: number, bottom: number, minimumWidth: number) {
  const span = Math.max(1, x1 - x0 + 1);
  const start = x0 + minimumWidth;
  const end = x1 - minimumWidth;
  if (end < start) return false;
  const rows = Math.max(1, bottom - top + 1);
  const window = Math.max(2, Math.min(12, Math.round(span * 0.06)));
  const seamCap = Math.min(14, Math.max(8, Math.round(span * 0.06)));
  const samples = new Float64Array(window * 2);
  const baselineAt = (x: number, y: number) => {
    let size = 0;
    for (let k = 1; k <= window; k++) {
      const left = x - k, right = x + k;
      if (left >= x0) samples[size++] = lum[y * width + left]!;
      if (right <= x1) samples[size++] = lum[y * width + right]!;
    }
    if (!size) return lum[y * width + x]!;
    for (let index = 1; index < size; index++) {
      const value = samples[index]!;
      let position = index - 1;
      while (position >= 0 && samples[position]! > value) { samples[position + 1] = samples[position]!; position--; }
      samples[position + 1] = value;
    }
    const middle = size >> 1;
    return size % 2 ? samples[middle]! : (samples[middle - 1]! + samples[middle]!) / 2;
  };
  const runs: { start: number; width: number }[] = [];
  let runStart = -1;
  let runShare = 0;
  for (let x = start; x <= end + 1; x++) {
    let dark = false;
    let share = 0;
    if (x <= end) {
      let count = 0, bright = 0;
      for (let y = top; y <= bottom; y++) {
        const baseline = baselineAt(x, y);
        if (baseline <= 0) continue;
        const value = lum[y * width + x]!;
        if (value < baseline - Math.max(1.2, baseline * 0.012)) count++;
        else if (value > baseline + Math.max(1.5, baseline * 0.02)) bright++;
      }
      share = Math.max(count, bright) / rows;
      dark = share >= 0.65;
    }
    if (dark) {
      if (runStart < 0) { runStart = x; runShare = 0; }
      runShare = Math.max(runShare, share);
    } else if (runStart >= 0) {
      const runWidth = x - runStart;
      if ((runWidth >= 3 || runShare >= 0.85) && runWidth <= seamCap) runs.push({ start: runStart, width: runWidth });
      runStart = -1;
    }
  }
  if (runStart >= 0) {
    const runWidth = end + 1 - runStart;
    if ((runWidth >= 3 || runShare >= 0.85) && runWidth <= seamCap) runs.push({ start: runStart, width: runWidth });
  }
  if (runs.length === 1) {
    const run = runs[0]!;
    if (run.start - x0 >= minimumWidth && x1 - (run.start + run.width - 1) >= minimumWidth) return true;
  } else if (runs.length === 2) {
    const first = runs[0]!, second = runs[1]!;
    if (first.start - x0 >= minimumWidth
      && second.start - (first.start + first.width - 1) - 1 >= minimumWidth
      && x1 - (second.start + second.width - 1) >= minimumWidth) return true;
  }
  return interiorDriftSeam(lum, width, x0, x1, top, bottom, minimumWidth);
}

function interiorDriftSeam(lum: Float32Array, width: number, x0: number, x1: number, top: number, bottom: number, minimumWidth: number) {
  const start = x0 + minimumWidth;
  const end = x1 - minimumWidth;
  const rows = bottom - top + 1;
  if (end - start < 4 || rows < 10) return false;
  const span = x1 - x0 + 1;
  const seamCap = Math.min(14, Math.max(8, Math.round(span * 0.06)));
  const values = new Float32Array(end - start + 1);
  const maxStep = Math.max(2, Math.round(rows * 0.02));
  const requiredRows = Math.max(10, Math.ceil(rows * 0.8));
  for (const sign of [1, -1] as const) {
    let previous = Number.NaN;
    let previousWidth = 0;
    let length = 0;
    let runMin = 0, runMax = 0;
    let bestLength = 0, bestMin = Number.POSITIVE_INFINITY, bestMax = Number.NEGATIVE_INFINITY;
    for (let y = top; y <= bottom; y++) {
      for (let x = start, index = 0; x <= end; x++, index++) values[index] = lum[y * width + x]!;
      const baseline = medianFloat(values);
      const threshold = sign > 0 ? Math.max(1.5, baseline * 0.02) : Math.max(1.2, baseline * 0.012);
      let nearCenter = Number.NaN, nearWidth = 0, nearStrength = Number.NEGATIVE_INFINITY;
      let farCenter = Number.NaN, farWidth = 0, farStrength = Number.NEGATIVE_INFINITY;
      let runStart = -1;
      for (let x = start; x <= end + 1; x++) {
        const on = x <= end && sign * (lum[y * width + x]! - baseline) >= threshold;
        if (on) { if (runStart < 0) runStart = x; continue; }
        if (runStart < 0) continue;
        const runWidth = x - runStart;
        if (runWidth <= seamCap) {
          const center = (runStart + x - 1) / 2;
          let strength = 0;
          for (let column = runStart; column < x; column++) strength += sign * (lum[y * width + column]! - baseline);
          strength /= runWidth;
          const near = !Number.isNaN(previous) && Math.abs(center - previous) <= maxStep;
          if (near) {
            if (strength > nearStrength) { nearCenter = center; nearWidth = runWidth; nearStrength = strength; }
          } else if (strength > farStrength) {
            farCenter = center; farWidth = runWidth; farStrength = strength;
          }
        }
        runStart = -1;
      }
      const candidate = Number.isNaN(nearCenter) ? farCenter : nearCenter;
      const candidateWidth = Number.isNaN(nearCenter) ? farWidth : nearWidth;
      if (Number.isNaN(candidate)) {
        previous = Number.NaN;
        length = 0;
        continue;
      }
      const smooth = !Number.isNaN(previous) && Math.abs(candidate - previous) <= maxStep && Math.abs(candidateWidth - previousWidth) <= 3;
      length = smooth ? length + 1 : 1;
      if (length === 1) { runMin = candidate; runMax = candidate; }
      else { runMin = Math.min(runMin, candidate); runMax = Math.max(runMax, candidate); }
      if (length > bestLength) { bestLength = length; bestMin = runMin; bestMax = runMax; }
      previous = candidate;
      previousWidth = candidateWidth;
    }
    if (bestLength >= requiredRows && bestMin - x0 >= minimumWidth && x1 - bestMax >= minimumWidth) return true;
  }
  return false;
}

type Span = { top: number; bottom: number };

function median(values: number[]): number {
  if (!values.length) return 0;
  return [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]!;
}

function selectKth(values: number[] | Float32Array, k: number): void {
  let left = 0, right = values.length - 1;
  while (left < right) {
    const pivot = values[k]!;
    let first = left, last = right;
    do {
      while (values[first]! < pivot) first++;
      while (values[last]! > pivot) last--;
      if (first <= last) {
        const value = values[first]!;
        values[first] = values[last]!;
        values[last] = value;
        first++;
        last--;
      }
    } while (first <= last);
    if (last < k) left = first;
    if (k < first) right = last;
  }
}

function medianInPlace(values: number[] | Float32Array): number {
  if (!values.length) return 0;
  const middle = Math.floor(values.length / 2);
  selectKth(values, middle);
  return values[middle]!;
}

function medianFloat(values: Float32Array): number {
  const middle = values.length >> 1;
  selectKth(values, middle);
  if (values.length % 2) return values[middle]!;
  let lower = values[0]!;
  for (let index = 1; index < middle; index++) lower = Math.max(lower, values[index]!);
  return (lower + values[middle]!) / 2;
}

function columnSpan(mask: Mask, width: number, height: number, x: number): Span | null {
  const holesAllowed = Math.max(3, Math.round(height * 0.02));
  let bestTop = -1, bestBottom = -1, bestLength = 0, runTop = -1, hole = 0;
  for (let y = 0; y < height; y++) {
    const i = y * width + x;
    if (mask.surfaces[i]) {
      if (runTop < 0) runTop = y;
      hole = 0;
      if (y - runTop + 1 > bestLength) { bestLength = y - runTop + 1; bestTop = runTop; bestBottom = y; }
    } else if (runTop >= 0) {
      hole++;
      if (hole > holesAllowed) runTop = -1;
    }
  }
  return bestLength >= 10 ? { top: bestTop, bottom: bestBottom } : null;
}

function splitAt(piece: { x0: number; x1: number; family: Family; forceLow: boolean; occluded?: boolean; ambiguous?: boolean }, cuts: number[], minimumWidth: number) {
  const ordered = [...new Set(cuts)].filter(cut => cut > piece.x0 + minimumWidth - 1 && cut < piece.x1 - minimumWidth + 1).sort((left, right) => left - right);
  const pieces: (typeof piece)[] = [];
  let start = piece.x0;
  for (const cut of ordered) {
    if (cut - start < minimumWidth || piece.x1 - cut + 1 < minimumWidth) continue;
    pieces.push({ x0: start, x1: cut - 1, family: piece.family, forceLow: piece.forceLow, occluded: piece.occluded, ambiguous: piece.ambiguous });
    start = cut;
  }
  pieces.push({ x0: start, x1: piece.x1, family: piece.family, forceLow: piece.forceLow, occluded: piece.occluded, ambiguous: piece.ambiguous });
  return pieces;
}

function splitSilhouette(mask: Mask, lum: Float32Array, width: number, height: number, piece: { x0: number; x1: number; family: Family; forceLow: boolean; occluded?: boolean; ambiguous?: boolean }, minimumWidth: number) {
  const spans: (Span | null)[] = [];
  const tops: number[] = [], bottoms: number[] = [];
  for (let x = piece.x0; x <= piece.x1; x++) {
    const span = columnSpan(mask, width, height, x);
    spans.push(span);
    if (span) { tops.push(span.top); bottoms.push(span.bottom); }
  }
  if (tops.length < minimumWidth) return [piece];
  const observedHeight = medianInPlace(bottoms) - medianInPlace(tops) + 1;
  const step = Math.max(8, Math.round(observedHeight * 0.25));
  const minSegment = Math.max(minimumWidth, Math.round((piece.x1 - piece.x0 + 1) * 0.25));
  let stepCut = -1, bestStep = 0, bestTopDifference = 0, bestBottomDifference = 0;
  const tolerance = Math.max(3, Math.round(step * 0.25));
  const purity = (values: number[], center: number) => {
    let close = 0;
    for (let index = 0; index < values.length; index++) if (Math.abs(values[index]! - center) <= tolerance) close++;
    return close / values.length;
  };
  const leftTops: number[] = [], rightTops: number[] = [], leftBottoms: number[] = [], rightBottoms: number[] = [];
  for (let cut = piece.x0 + minSegment; cut <= piece.x1 - minSegment + 1; cut++) {
    leftTops.length = 0; rightTops.length = 0; leftBottoms.length = 0; rightBottoms.length = 0;
    for (let x = piece.x0; x <= piece.x1; x++) {
      const span = spans[x - piece.x0];
      if (!span) continue;
      if (x < cut) { leftTops.push(span.top); leftBottoms.push(span.bottom); }
      else { rightTops.push(span.top); rightBottoms.push(span.bottom); }
    }
    if (leftTops.length < minSegment || rightTops.length < minSegment) continue;
    const leftTop = medianInPlace(leftTops), rightTop = medianInPlace(rightTops);
    const leftBottom = medianInPlace(leftBottoms), rightBottom = medianInPlace(rightBottoms);
    const agreement = Math.min(purity(leftTops, leftTop), purity(rightTops, rightTop), purity(leftBottoms, leftBottom), purity(rightBottoms, rightBottom));
    if (agreement < 0.8) continue;
    const topDifference = Math.abs(leftTop - rightTop);
    const bottomDifference = Math.abs(leftBottom - rightBottom);
    const difference = Math.max(topDifference, bottomDifference);
    const score = difference * agreement;
    if (score > bestStep) { bestStep = score; stepCut = cut; bestTopDifference = topDifference; bestBottomDifference = bottomDifference; }
  }
  const topStep = bestStep >= step * 0.8 && bestTopDifference >= step * 0.8;
  const bottomOnlyStep = bestStep >= step * 0.8 && bestTopDifference < step * 0.8 && bestBottomDifference >= step * 0.8;
  const grouped = topStep ? [stepCut] : [];
  const segments = splitAt(piece, grouped, minSegment);
  const result: (typeof segments) = [];
  for (const segment of segments) {
    const segmentAmbiguous = piece.ambiguous === true;
    const segmentWidth = segment.x1 - segment.x0 + 1;
    if (segmentWidth < minimumWidth * 2) { result.push({ ...segment, ambiguous: segmentAmbiguous }); continue; }
    const segmentTops: number[] = [], segmentBottoms: number[] = [];
    for (let x = segment.x0; x <= segment.x1; x++) {
      const span = spans[x - piece.x0];
      if (span) { segmentTops.push(span.top); segmentBottoms.push(span.bottom); }
    }
    if (segmentTops.length < minimumWidth) { result.push({ ...segment, ambiguous: segmentAmbiguous }); continue; }
    const top = medianInPlace(segmentTops), bottom = medianInPlace(segmentBottoms);
    if (bottom - top + 1 > segmentWidth * 0.8) { result.push({ ...segment, ambiguous: segmentAmbiguous }); continue; }
    const margin = Math.max(1, Math.round((bottom - top) * 0.08));
    const profile = new Float32Array(segmentWidth);
    const values: number[] = [];
    for (let x = segment.x0; x <= segment.x1; x++) {
      values.length = 0;
      for (let y = Math.max(0, top + margin); y <= Math.min(height - 1, bottom - margin); y++) values.push(lum[y * width + x]!);
      profile[x - segment.x0] = medianInPlace(values);
    }
    const smoothed = smoothProfile(profile, 1);
    const positives: number[] = [];
    for (let index = 0; index < smoothed.length; index++) if (smoothed[index]! > 0) positives.push(smoothed[index]!);
    const baseline = medianInPlace(positives);
    if (baseline <= 0) { result.push({ ...segment, ambiguous: segmentAmbiguous }); continue; }
    const threshold = Math.max(12, baseline * 0.2);
    const minSide = Math.max(minimumWidth, Math.round(segmentWidth * 0.2));
    const thresholdBright = Math.max(10, baseline * 0.16);
    const dark = new Float32Array(segmentWidth);
    const bright = new Float32Array(segmentWidth);
    for (let index = 0; index < segmentWidth; index++) {
      const x = segment.x0 + index;
      let darkCount = 0, brightCount = 0, total = 0;
      for (let y = Math.max(0, top + margin); y <= Math.min(height - 1, bottom - margin); y++) {
        total++;
        const value = lum[y * width + x]!;
        if (value < baseline - threshold) darkCount++;
        else if (value > baseline + thresholdBright) brightCount++;
      }
      dark[index] = total ? darkCount / total : 0;
      bright[index] = total ? brightCount / total : 0;
    }
    const seamCap = Math.max(2, Math.min(14, Math.round(segmentWidth * 0.08)));
    const hasStripe = (shares: Float32Array, brightPolarity: boolean) => {
      let start = -1;
      for (let index = 0; index <= segmentWidth; index++) {
        const on = index < segmentWidth && shares[index]! >= 0.72;
        if (on) { if (start < 0) start = index; continue; }
        if (start < 0) continue;
        const stripeWidth = index - start;
        const center = segment.x0 + Math.round((start + index - 1) / 2);
        if (stripeWidth <= seamCap && center - segment.x0 >= minSide && segment.x1 - center >= minSide) {
          const band = Math.min(2, Math.max(1, Math.round((bottom - top) * 0.02)));
          let hits = 0, rows = 0;
          for (let y = top; y <= Math.min(bottom, top + band); y++) {
            rows++;
            const value = lum[y * width + center]!;
            if (brightPolarity ? value > baseline + thresholdBright : value < baseline - threshold) hits++;
          }
          if (hits === rows) return true;
        }
        start = -1;
      }
      return false;
    };
    if (hasStripe(dark, false) || hasStripe(bright, true)) { result.push({ ...segment, ambiguous: true }); continue; }
    result.push({ ...segment, ambiguous: segmentAmbiguous });
  }
  if (bottomOnlyStep && !topStep) return [{ ...(result[0] ?? piece), occluded: true, ambiguous: Boolean(piece.ambiguous || result[0]?.ambiguous) }];
  return result;
}


function mergeFlankedStripes(mask: Mask, pixels: Uint8ClampedArray, bg: [number, number, number], width: number, height: number, pieces: { x0: number; x1: number; family: Family; forceLow: boolean; ambiguous?: boolean }[], maximumStripe: number) {

  const luminanceAt = (x: number, y: number) => {
    const offset = (y * width + x) * 4;
    return pixels[offset]! * 0.299 + pixels[offset + 1]! * 0.587 + pixels[offset + 2]! * 0.114;
  };
  const continuityOf = (x0: number, x1: number, top: number, bottom: number, base: number) => {
    let total = 0, hits = 0;
    const threshold = Math.max(10, base * 0.12);
    for (let y = top; y <= bottom; y++) {
      for (let x = x0; x <= x1; x++) {
        total++;
        if (Math.abs(luminanceAt(x, y) - base) >= threshold) hits++;
      }
    }
    return total ? hits / total : 0;
  };
  const bodyTone = (piece: { x0: number; x1: number }, top: number, bottom: number) => {
    const values: number[] = [];
    const left = piece.x0 + Math.max(2, Math.round((piece.x1 - piece.x0) * 0.2));
    const right = piece.x1 - Math.max(2, Math.round((piece.x1 - piece.x0) * 0.2));
    for (let y = top; y <= bottom; y += Math.max(1, Math.round((bottom - top) / 8))) {
      for (let x = left; x <= right; x += Math.max(1, Math.round((right - left) / 8))) values.push(luminanceAt(x, y));
    }
    return median(values);
  };
  const result = [...pieces];
  let index = 1;
  while (index < result.length - 1) {
    const left = result[index - 1]!, middle = result[index]!, right = result[index + 1]!;
    const adjacent = middle.x0 <= left.x1 + 3 && right.x0 <= middle.x1 + 3 && left.x1 < middle.x0 && middle.x1 < right.x0;
    const stripeWidth = middle.x1 - middle.x0 + 1;
    const narrowMiddle = stripeWidth <= maximumStripe || stripeWidth <= Math.min(left.x1 - left.x0 + 1, right.x1 - right.x0 + 1) * 0.8;
    if (left.family === right.family && middle.family !== left.family && adjacent && narrowMiddle) {
      const spans = [left, right].map(piece => {
        const tops: number[] = [], bottoms: number[] = [];
        for (let x = piece.x0; x <= piece.x1; x++) {
          const span = columnSpan(mask, width, height, x);
          if (span) { tops.push(span.top); bottoms.push(span.bottom); }
        }
        return tops.length ? { top: median(tops), bottom: median(bottoms) } : null;
      });
      const tolerance = Math.max(3, Math.round(height * 0.03));
      if (spans[0] && spans[1] && Math.abs(spans[0].top - spans[1].top) <= tolerance && Math.abs(spans[0].bottom - spans[1].bottom) <= tolerance) {
        const base = bodyTone(left, Math.max(spans[0].top, spans[1].top), Math.min(spans[0].bottom, spans[1].bottom));
        const continuity = continuityOf(middle.x0, middle.x1, Math.max(spans[0].top, spans[1].top), Math.min(spans[0].bottom, spans[1].bottom), base);
        result.splice(index - 1, 3, { x0: left.x0, x1: right.x1, family: left.family, forceLow: left.forceLow || right.forceLow, ambiguous: Boolean(left.ambiguous || middle.ambiguous || right.ambiguous || continuity >= 0.7) });
        index = Math.max(1, index - 1);
        continue;
      }
    }
    index++;
  }
  const spanOf = (piece: { x0: number; x1: number }) => {
    const tops: number[] = [], bottoms: number[] = [];
    for (let x = piece.x0; x <= piece.x1; x++) {
      const span = columnSpan(mask, width, height, x);
      if (span) { tops.push(span.top); bottoms.push(span.bottom); }
    }
    return tops.length ? { top: median(tops), bottom: median(bottoms) } : null;
  };
  const closeGap = Math.max(6, Math.round(maximumStripe * 0.5));
  let joined = 0;
  while (joined < result.length - 1) {
    const left = result[joined]!, right = result[joined + 1]!;
    const gap = right.x0 - left.x1 - 1;
    if (left.family === right.family && gap >= 0 && gap <= closeGap) {
      const leftSpan = spanOf(left), rightSpan = spanOf(right);
      const spanTolerance = leftSpan ? Math.max(3, Math.round((leftSpan.bottom - leftSpan.top) * 0.08)) : 3;
      const overlapTop = leftSpan && rightSpan ? Math.max(leftSpan.top, rightSpan.top) : 0;
      const overlapBottom = leftSpan && rightSpan ? Math.min(leftSpan.bottom, rightSpan.bottom) : 0;
      let gapColumns = 0;
      const gapShares: number[] = [];
      if (gap > 0) {
        const trim = gap >= 3 ? 1 : 0;
        for (let x = left.x1 + 1 + trim; x <= right.x0 - 1 - trim; x++) {
          gapColumns++;
          let rows = 0, foreground = 0;
          for (let y = overlapTop; y <= overlapBottom; y++) {
            rows++;
            const i = y * width + x;
            if (mask.surfaces[i]) { foreground++; continue; }
            const offset = i * 4;
            const distance = Math.abs(pixels[offset]! - bg[0]) + Math.abs(pixels[offset + 1]! - bg[1]) + Math.abs(pixels[offset + 2]! - bg[2]);
            if (distance >= 44) foreground++;
          }
          const fraction = rows ? foreground / rows : 0;
          gapShares.push(fraction);
        }
      }
      const supportedColumns = gapShares.filter(share => share >= 0.05).length;
      const solidGap = gap === 0 || (gapColumns > 0 && supportedColumns * 4 >= gapColumns * 3 && gapShares.every(share => share >= 0.05));
      if (leftSpan && rightSpan && solidGap && Math.abs(leftSpan.top - rightSpan.top) <= spanTolerance && Math.abs(leftSpan.bottom - rightSpan.bottom) <= spanTolerance) {
        const base = bodyTone(left, leftSpan.top, leftSpan.bottom);
        const continuity = gap === 0 ? 0 : continuityOf(left.x1 + 1, right.x0 - 1, overlapTop, overlapBottom, base);
        result.splice(joined, 2, { x0: left.x0, x1: right.x1, family: left.family, forceLow: left.forceLow || right.forceLow, ambiguous: Boolean(left.ambiguous || right.ambiguous || continuity >= 0.7) });
        continue;
      }
    }
    joined++;
  }
  return result;
}

function averageColor(pixels: Uint8ClampedArray, width: number, height: number, x0: number, x1: number, y0: number, y1: number) {
  const left = Math.max(0, x0), right = Math.min(width - 1, x1), top = Math.max(0, y0), bottom = Math.min(height - 1, y1);
  if (right < left || bottom < top) return null;
  let r = 0, g = 0, b = 0, n = 0;
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) {
      const offset = (y * width + x) * 4;
      r += pixels[offset]!; g += pixels[offset + 1]!; b += pixels[offset + 2]!;
      n++;
    }
  }
  if (!n) return null;
  r /= n; g /= n; b /= n;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  return { r, g, b, lum: 0.2126 * r + 0.7152 * g + 0.0722 * b, sat: max > 0 ? (max - min) / max : 0, hue: hueOf(r, g, b, max, max - min) };
}

function colorDistance(a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) {
  return Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);
}

function brightBoundary(pixels: Uint8ClampedArray, width: number, height: number, innerLeft: number, innerRight: number, fromY: number, direction: number, depth: number, bodyLum: number, bgLum: number) {
  const nearFrom = direction > 0 ? fromY + 1 : fromY - depth;
  const nearTo = direction > 0 ? fromY + depth : fromY - 1;
  const near = averageColor(pixels, width, height, innerLeft, innerRight, nearFrom, nearTo);
  if (!near) return false;
  return bgLum < 150 && near.lum > 200 && near.sat < 0.16 && near.lum > bodyLum + 40;
}

function interruptedBeyond(pixels: Uint8ClampedArray, width: number, height: number, innerLeft: number, innerRight: number, fromY: number, direction: number, signature: readonly [number, number, number], pitch: number) {
  const limit = Math.min(direction > 0 ? height - 1 - fromY : fromY, Math.round(pitch * 8));
  if (limit < 8) return null;
  let gap = 0, bright = 0;
  for (let d = 2; d <= limit; d++) {
    const y = fromY + direction * d;
    const sample = averageColor(pixels, width, height, innerLeft, innerRight, y, y);
    if (!sample) break;
    const distance = Math.abs(sample.r - signature[0]) + Math.abs(sample.g - signature[1]) + Math.abs(sample.b - signature[2]);
    if (distance <= 70) {
      if (gap >= 3) return { bright: bright / gap >= 0.6 };
      gap = 0;
      bright = 0;
      continue;
    }
    gap++;
    if (sample.lum > 200 && sample.sat < 0.16) bright++;
  }
  return null;
}

function bandReturnsToBackground(pixels: Uint8ClampedArray, width: number, height: number, innerLeft: number, innerRight: number, bottom: number, pitch: number) {
  const limit = Math.min(height - 1 - bottom, Math.max(Math.round(pitch * 5), Math.round(height * 0.15)));
  if (limit < 10) return false;
  const skip = Math.max(3, Math.round(pitch * 0.5));
  for (let d = skip; d <= limit - 3; d++) {
    const before = averageColor(pixels, width, height, innerLeft, innerRight, bottom + d, bottom + d + 1);
    const after = averageColor(pixels, width, height, innerLeft, innerRight, bottom + d + 2, bottom + d + 3);
    if (before && after && colorDistance(before, after) >= 55) return true;
  }
  return false;
}

function occluderBelow(pixels: Uint8ClampedArray, width: number, height: number, x0: number, x1: number, innerLeft: number, innerRight: number, bottom: number, bgLum: number, body: readonly [number, number, number]) {
  if (bottom >= height - 2) return false;
  const depth = Math.max(3, Math.round(height * 0.03));
  const from = bottom + 1;
  const to = Math.min(height - 1, bottom + depth);
  const below = averageColor(pixels, width, height, innerLeft, innerRight, from, to);
  if (!below) return false;
  if (below.lum > 200 && below.sat < 0.2) return false;
  let sum = 0, sumSq = 0, samples = 0;
  for (let y = from; y <= to; y++) {
    for (let x = Math.max(0, innerLeft); x <= Math.min(width - 1, innerRight); x++) {
      const value = 0.2126 * pixels[(y * width + x) * 4]! + 0.7152 * pixels[(y * width + x) * 4 + 1]! + 0.0722 * pixels[(y * width + x) * 4 + 2]!;
      sum += value; sumSq += value * value; samples++;
    }
  }
  if (!samples) return false;
  const spread = Math.sqrt(Math.max(0, sumSq / samples - (sum / samples) ** 2));
  if (spread > 16) return false;
  const pad = Math.max(3, Math.round((x1 - x0 + 1) * 0.15));
  const left = averageColor(pixels, width, height, Math.max(0, x0 - pad), x0 - 1, from, to);
  const right = averageColor(pixels, width, height, Math.min(width - 1, x1 + 1), Math.min(width - 1, x1 + pad), from, to);
  const sides = [left?.lum, right?.lum].filter((value): value is number => value !== undefined);
  const localBg = sides.length ? Math.min(...sides) : bgLum;
  const bgDistance = Math.abs(below.lum - localBg);
  const bodyDistance = Math.abs(below.r - body[0]) + Math.abs(below.g - body[1]) + Math.abs(below.b - body[2]);
  return bgDistance > Math.max(18, localBg * 0.35) && bodyDistance > 60 && Math.abs(below.lum - bgLum) > Math.max(18, bgLum * 0.35);
}

function adjacentOffset(pixels: Uint8ClampedArray, mask: Mask, width: number, height: number, x0: number, x1: number, family: Family, top: number, bottom: number, pitch: number, signature: [number, number, number], claimed: Uint8Array) {
  const target = FAMILIES.indexOf(family);
  const step = Math.max(6, Math.round(pitch * 1.5));
  const limit = Math.max(6, Math.round((x1 - x0 + 1) * 0.35));
  const shareOf = (x: number, span: Span) => {
    let same = 0, total = 0;
    let r = 0, g = 0, b = 0;
    for (let y = span.top; y <= span.bottom; y++) {
      const i = y * width + x;
      if (!mask.values[i]) continue;
      total++;
      if (mask.families[i] === target) same++;
      const offset = i * 4;
      r += pixels[offset]!; g += pixels[offset + 1]!; b += pixels[offset + 2]!;
    }
    if (!total) return { share: 0, distance: 255 * 3 };
    return { share: same / total, distance: Math.abs(r / total - signature[0]) + Math.abs(g / total - signature[1]) + Math.abs(b / total - signature[2]) };
  };
  const inspect = (from: number, direction: number) => {
    let seen = 0, differ = 0, gap = 0;
    for (let k = 1; k <= limit; k++) {
      const x = from + direction * k;
      if (x < 1 || x >= width - 1) break;
      if (claimed[x]) break;
      const span = columnSpan(mask, width, height, x);
      if (!span) { gap++; if (gap > 2) break; continue; }
      gap = 0;
      const sample = shareOf(x, span);
      if (sample.share < 0.4 || sample.distance > 70) continue;
      const overlap = Math.min(bottom, span.bottom) - Math.max(top, span.top);
      const smaller = Math.min(bottom - top + 1, span.bottom - span.top + 1);
      if (overlap < smaller * 0.25) continue;
      seen++;
      if (Math.abs(span.top - top) >= step || Math.abs(span.bottom - bottom) >= step) differ++;
    }
    return seen >= 5 && differ >= Math.max(5, Math.round(seen * 0.6));
  };
  return inspect(x0 - 1, -1) || inspect(x1 + 1, 1);
}

export function analyzeChipPixels(input: Uint8ClampedArray | readonly number[], width: number, height: number, options: AnalyzeOptions = {}): DetectedStack[] {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 8 || height < 8) throw new Error('Unsupported image dimensions');
  if (input.length < width * height * 4) throw new Error('Image data is incomplete');
  const rgba = input instanceof Uint8ClampedArray ? input : new Uint8ClampedArray(input as readonly number[]);
  const scaled = downscale(rgba, width, height, options.maxDimension ?? MAX_DIMENSION);
  const workWidth = scaled.width, workHeight = scaled.height;
  const pixels = scaled.rgba;
  const clues = background(pixels, workWidth, workHeight);
  const lum = new Float32Array(workWidth * workHeight);
  for (let i = 0, offset = 0; i < workWidth * workHeight; i++, offset += 4) lum[i] = 0.2126 * pixels[offset]! + 0.7152 * pixels[offset + 1]! + 0.0722 * pixels[offset + 2]!;
  const mask = buildMask(pixels, lum, workWidth, workHeight, clues);

  const density = new Float32Array(workWidth);
  for (let x = 0; x < workWidth; x++) {
    let count = 0;
    for (let y = 0; y < workHeight; y++) count += mask.surfaces[y * workWidth + x]!;
    density[x] = count / workHeight;
  }
  const smoothDensity = smoothProfile(density, Math.max(1, Math.round(workWidth / 260)));
  let peakDensity = 0;
  for (let x = 0; x < workWidth; x++) peakDensity = Math.max(peakDensity, smoothDensity[x]!);
  if (peakDensity < 0.08) return [];
  const threshold = Math.max(0.07, peakDensity * 0.38);
  const runs: { x0: number; x1: number }[] = [];
  const gap = Math.max(2, Math.round(workWidth * 0.008));
  let start = -1, empty = 0;
  for (let x = 0; x < workWidth; x++) {
    if (smoothDensity[x]! >= threshold) {
      if (start < 0) start = x;
      empty = 0;
    } else if (start >= 0) {
      empty++;
      if (empty > gap) { runs.push({ x0: start, x1: x - empty }); start = -1; empty = 0; }
    }
  }
  if (start >= 0) runs.push({ x0: start, x1: workWidth - 1 });

  const valleys: { x0: number; x1: number }[] = [];
  for (const run of runs) {
    if (run.x1 - run.x0 < 4) continue;
    let valleyStart = -1;
    for (let x = run.x0 + 2; x <= run.x1 - 2; x++) {
      if (smoothDensity[x]! < peakDensity * 0.16) {
        if (valleyStart < 0) valleyStart = x;
      } else if (valleyStart >= 0) {
        if (x - valleyStart >= 3) valleys.push({ x0: valleyStart, x1: x - 1 });
        valleyStart = -1;
      }
    }
    if (valleyStart >= 0 && run.x1 - valleyStart >= 3) valleys.push({ x0: valleyStart, x1: run.x1 });
  }
  const runsWithoutValleys: { x0: number; x1: number }[] = [];
  for (const run of runs) {
    let start = run.x0;
    for (const valley of valleys) {
      if (valley.x1 <= start || valley.x0 >= run.x1) continue;
      if (valley.x0 - start >= 6) runsWithoutValleys.push({ x0: start, x1: valley.x0 - 1 });
      start = valley.x1 + 1;
    }
    if (run.x1 - start >= 6) runsWithoutValleys.push({ x0: start, x1: run.x1 });
  }
  const backgroundLike = new Uint8Array(workWidth);
  for (let x = 0; x < workWidth; x++) backgroundLike[x] = columnSpan(mask, workWidth, workHeight, x) ? 0 : 1;
  for (let x = 0; x < workWidth;) {
    if (backgroundLike[x]) { x++; continue; }
    let end = x;
    while (end < workWidth && !backgroundLike[end]) end++;
    if (x > 0 && end < workWidth && backgroundLike[x - 1] && backgroundLike[end] && end - x < 3) {
      for (let fill = x; fill < end; fill++) backgroundLike[fill] = 1;
    }
    x = end;
  }
  const pieces: { x0: number; x1: number }[] = [];
  for (const run of runsWithoutValleys) {
    let cursor = run.x0;
    let emptyStart = -1;
    for (let x = run.x0; x <= run.x1 + 1; x++) {
      const empty = x <= run.x1 && backgroundLike[x] === 1;
      if (empty) {
        if (emptyStart < 0) emptyStart = x;
      } else if (emptyStart >= 0) {
        const emptyWidth = x - emptyStart;
        if (emptyWidth >= 3 && emptyStart - cursor >= 6 && run.x1 - (x - 1) >= 6) {
          pieces.push({ x0: cursor, x1: emptyStart - 1 });
          cursor = x;
        }
        emptyStart = -1;
      }
    }
    if (run.x1 - cursor >= 6) pieces.push({ x0: cursor, x1: run.x1 });
  }
  let split: { x0: number; x1: number; family: Family; forceLow: boolean; ambiguous?: boolean }[] = [];
  for (const run of pieces) {
    let segmentStart = run.x0;
    const runVotes = familyVotes(mask, workWidth, run.x0, run.x1, 0, workHeight - 1);
    let current = runVotes.sorted[0]?.[0] ?? 'unknown';
    const blackVote = runVotes.counts.get('black') ?? 0;
    if (runVotes.total > 0 && blackVote / runVotes.total >= 0.4) current = 'black';
    let pending = 0, pendingStart = -1;
    for (let x = run.x0 + 1; x <= run.x1; x++) {
      const votes = familyVotes(mask, workWidth, x, x, 0, workHeight - 1);
      const family = votes.sorted[0]?.[0] ?? 'unknown';
      const share = votes.total ? (votes.sorted[0]?.[1] ?? 0) / votes.total : 0;
      const meaningful = CHROMA.includes(family) || family === 'white';
      if (family === current || share < 0.34 || !meaningful) { pending = 0; pendingStart = -1; continue; }
      if (pending === 0) pendingStart = x;
      pending++;
      if (pending >= Math.max(4, Math.round((run.x1 - run.x0 + 1) * 0.05))) {
        if (pendingStart - segmentStart >= 5) split.push({ x0: segmentStart, x1: pendingStart - 1, family: current, forceLow: false });
        segmentStart = pendingStart;
        current = family;
        pending = 0;
        pendingStart = -1;
        x = segmentStart;
      }
    }
    if (run.x1 - segmentStart >= 4) split.push({ x0: segmentStart, x1: run.x1, family: current, forceLow: false });
  }
  const wideCluster = split.some(piece => piece.x1 - piece.x0 > workWidth * 0.35);
  const faces = wideCluster ? detectTopFaces(pixels, mask, lum, clues.bgLum, workWidth, workHeight) : [];
  split = mergeFlankedStripes(mask, pixels, clues.bg, workWidth, workHeight, split, Math.max(24, Math.round(workWidth * 0.03)));
  const expanded: { x0: number; x1: number; family: Family; forceLow: boolean; ambiguous?: boolean }[] = [];
  for (const piece of split) {
    const width = piece.x1 - piece.x0 + 1;
    if (width <= workWidth * 0.35) { expanded.push(piece); continue; }
    const centers = faces.filter(face => face.cx >= piece.x0 && face.cx <= piece.x1 && face.x1 - face.x0 < width * 0.45).map(face => face.cx).sort((a, b) => a - b);
    if (centers.length < 2) { expanded.push({ ...piece, forceLow: false }); continue; }
    const cuts: number[] = [];
    for (let i = 1; i < centers.length; i++) cuts.push(Math.round((centers[i - 1]! + centers[i]!) / 2));
    let start = piece.x0;
    for (const cut of [...new Set(cuts)].filter(cut => cut > start + 6 && cut < piece.x1 - 6)) {
      expanded.push({ x0: start, x1: cut - 1, family: piece.family, forceLow: true, ambiguous: piece.ambiguous });
      start = cut;
    }
    expanded.push({ x0: start, x1: piece.x1, family: piece.family, forceLow: true, ambiguous: piece.ambiguous });
  }
  const minimumWidth = Math.max(7, Math.round(workWidth * 0.02));
  const separated: { x0: number; x1: number; family: Family; forceLow: boolean; occluded?: boolean; ambiguous?: boolean }[] = [];
  for (const piece of expanded) {
    if (!piece.forceLow) { separated.push(...splitSilhouette(mask, lum, workWidth, workHeight, piece, minimumWidth)); continue; }
    const pieceTops: number[] = [], pieceBottoms: number[] = [];
    for (let x = piece.x0; x <= piece.x1; x++) {
      const span = columnSpan(mask, workWidth, workHeight, x);
      if (span) { pieceTops.push(span.top); pieceBottoms.push(span.bottom); }
    }
    const seam = pieceTops.length >= minimumWidth * 2 && interiorSeam(lum, workWidth, piece.x0, piece.x1, median(pieceTops), median(pieceBottoms), minimumWidth);
    separated.push(seam ? { ...piece, ambiguous: true } : piece);
  }
  const claimed = new Uint8Array(workWidth);
  for (const piece of separated) for (let x = piece.x0; x <= piece.x1; x++) claimed[x] = 1;
  const found: { stack: DetectedStack; area: number; aspect: number; mixed: boolean }[] = [];
  for (const run of separated) {
    const stackWidth = run.x1 - run.x0 + 1;
    if (stackWidth < minimumWidth) continue;
    const innerLeft = run.x0 + Math.round(stackWidth * 0.08);
    const innerRight = run.x1 - Math.round(stackWidth * 0.08);
    const coverage = new Float32Array(workHeight);
    for (let y = 0; y < workHeight; y++) {
      let count = 0;
      for (let x = innerLeft; x <= innerRight; x++) {
        const i = y * workWidth + x;
        if (mask.values[i] && FAMILIES[mask.families[i]!] === run.family) count++;
      }
      coverage[y] = count / Math.max(1, innerRight - innerLeft + 1);
    }
    const smoothed = smoothProfile(coverage, 1);
    let top = -1, bottom = -1, bestLength = 0, runTop = -1, hole = 0;
    const holesAllowed = Math.max(2, Math.round(workHeight * 0.014));
    for (let y = 0; y < workHeight; y++) {
      if (smoothed[y]! >= 0.28) {
        if (runTop < 0) runTop = y;
        hole = 0;
        if (y - runTop + 1 > bestLength) { bestLength = y - runTop + 1; top = runTop; bottom = y; }
      } else if (runTop >= 0) {
        hole++;
        if (hole > holesAllowed) runTop = -1;
      }
    }
    if (top < 0 || bestLength < 10) continue;
    while (top > 0 && smoothed[top - 1]! >= 0.12) top--;
    while (bottom < workHeight - 1 && smoothed[bottom + 1]! >= 0.12) bottom++;
    let interrupted = false;
    {
      let segmentStart = -1, gapRun = 0;
      for (let y = 0; y <= workHeight; y++) {
        const on = y < workHeight && smoothed[y]! >= 0.12;
        if (on) { if (segmentStart < 0) segmentStart = y; gapRun = 0; continue; }
        if (segmentStart < 0) continue;
        gapRun++;
        if (y < workHeight && gapRun <= holesAllowed) continue;
        const segmentEnd = y - gapRun;
        if ((segmentEnd < top || segmentStart > bottom) && segmentEnd - segmentStart + 1 >= Math.max(5, holesAllowed + 1)) interrupted = true;
        segmentStart = -1;
        gapRun = 0;
      }
    }
    if (!interrupted) {
      let coreTop = top, coreBottom = bottom;
      while (coreTop <= coreBottom && smoothed[coreTop]! < 0.7) coreTop++;
      while (coreBottom >= coreTop && smoothed[coreBottom]! < 0.7) coreBottom--;
      let dipRun = 0, dipMax = 0;
      for (let y = coreTop; y <= coreBottom; y++) {
        if (smoothed[y]! < 0.55) { dipRun++; dipMax = Math.max(dipMax, dipRun); }
        else dipRun = 0;
      }
      if (dipMax >= Math.max(6, Math.round((coreBottom - coreTop + 1) * 0.15))) interrupted = true;
    }
    const stackHeight = bottom - top + 1;
    if (stackHeight < 10 || stackWidth > workWidth * 0.7) continue;
    if (stackHeight > workHeight * 0.92) continue;
    if (run.forceLow && stackHeight > workHeight * 0.72) continue;
    const aspect = stackHeight / stackWidth;
    if (aspect < 0.15) continue;
    if (aspect > 6 && stackWidth < workWidth * 0.09) continue;

    const darkFamily = run.family === 'black';
    const bandInset = darkFamily ? 0.05 : 0.24;
    const bandLeft = run.x0 + Math.round(stackWidth * bandInset);
    const bandRight = run.x1 - Math.round(stackWidth * bandInset);
    const bandWidth = Math.max(2, bandRight - bandLeft + 1);
    const lumProfile = new Float32Array(workHeight);
    const dotProfile = new Float32Array(workHeight);
    const rowQuartile = new Float32Array(workHeight);
    let minLum = 255, maxLum = 0;
    for (let y = top; y <= bottom; y++) {
      let total = 0;
      const row: number[] = [];
      for (let x = bandLeft; x <= bandRight; x++) {
        const value = lum[y * workWidth + x]!;
        total += value;
        row.push(value);
        if (value < minLum) minLum = value;
        if (value > maxLum) maxLum = value;
      }
      lumProfile[y] = total / bandWidth;
      row.sort((a, b) => a - b);
      const median = row[Math.floor(row.length / 2)]!;
      rowQuartile[y] = row[Math.floor(row.length * 0.25)]!;
      const range = maxLum - minLum;
      let dots = 0;
      for (let x = bandLeft; x <= bandRight; x++) {
        const sample = pixel(pixels, (y * workWidth + x) * 4);
        if (run.family === 'white') {
          if (sample.lum < median - Math.max(10, range * 0.12)) dots++;
        } else if (sample.sat < 0.34 && sample.v > 0.52 && sample.lum > median + 5) dots++;
      }
      dotProfile[y] = dots / bandWidth;
    }
    let signal = smoothProfile(dotProfile, 1);
    if (run.family === 'black') {
      const seams = new Float32Array(workHeight);
      for (let y = top; y <= bottom; y++) {
        let total = 0;
        for (let x = bandLeft; x <= bandRight; x++) {
          const upper = lum[Math.max(0, y - 1) * workWidth + x]!;
          const lower = lum[Math.min(workHeight - 1, y + 1) * workWidth + x]!;
          total += Math.abs(lower - upper);
        }
        seams[y] = total / bandWidth;
      }
      signal = smoothProfile(seams, 1);
    }
    const thinStack = stackHeight >= stackWidth * 0.5;
    const pitchCap = Math.round(stackHeight / (thinStack ? 96 : 70));
    const minPitch = run.family === 'black' ? (thinStack ? Math.max(4, Math.min(Math.round(stackWidth * 0.06), Math.round(stackHeight / 96))) : Math.max(2, Math.round(stackWidth * 0.06))) : Math.max(thinStack ? 4 : 2, Math.min(Math.round(stackWidth * 0.06), pitchCap));
    const regularMax = thinStack ? Math.max(minPitch + 2, Math.round(Math.min(stackWidth * 0.2, stackHeight * 0.5))) : Math.max(minPitch + 2, Math.round(stackWidth * 0.15));
    const maxPitch = aspect < 0.9 ? Math.max(regularMax, Math.round(Math.min(stackWidth * 0.4, stackHeight * 0.85))) : regularMax;
    const nearEdge = run.x0 <= Math.max(2, Math.round(workWidth * 0.02)) || run.x1 >= workWidth - Math.max(2, Math.round(workWidth * 0.02));
    const estimate = autocorrelationPitch(signal, top, bottom, minPitch, maxPitch);
    const weak = !estimate.pitch || estimate.strength < 0.12;
    if (weak && !run.forceLow && !nearEdge) continue;
    const pitch = weak ? Math.max(4, Math.round(stackWidth * 0.09)) : estimate.pitch;
    const strength = weak ? 0 : estimate.strength;
    const minPeakDistance = Math.max(2, Math.round(pitch * 0.5));
    const rawPeaks = peaksOf(signal, top, bottom, minPeakDistance, Math.max(0.05, 0.12));
    const seamSignal = new Float32Array(workHeight);
    let seamAmplitude = 0;
    for (let y = top; y <= bottom; y++) {
      const above = rowQuartile[Math.max(top, y - 2)]!;
      const below = rowQuartile[Math.min(bottom, y + 2)]!;
      const value = Math.max(0, (above + below) / 2 - rowQuartile[y]!);
      seamSignal[y] = value;
      if (value > seamAmplitude) seamAmplitude = value;
    }
    if (seamAmplitude > 0) for (let y = top; y <= bottom; y++) seamSignal[y] = seamSignal[y]! / seamAmplitude;
    const seamEstimate = seamAmplitude > 0 ? autocorrelationPitch(seamSignal, top, bottom, minPitch, maxPitch) : { pitch: 0, strength: 0 };
    const seamPitch = seamEstimate.pitch;
    const seamPeaks = seamPitch >= 2 ? peaksOf(smoothProfile(seamSignal, 1), top, bottom, Math.max(2, Math.round(seamPitch * 0.5)), 0.2) : [];
    const seamRatio = seamPitch >= 2 ? pitch / seamPitch : 1;
    const seamDisagrees = seamRatio >= 1.35 || seamRatio <= 1 / 1.35;
    const seamMismatch = seamPitch >= 2 && seamDisagrees
      && (seamRatio >= 1.35
        ? (seamEstimate.strength >= 0.4 || (run.family === 'black' && seamRatio >= 1.6))
        : seamEstimate.strength >= 0.75);
    const harmonicSeam = seamMismatch && seamRatio >= 1.6 && (seamPeaks.length >= 3 || run.family === 'black');
    let downscaleAmbiguous = false;
    if (scaled.scale < 1 && pitch >= 4) {
      const halfLag = Math.max(2, Math.round(pitch / 2));
      const halfFine = autocorrelationPitch(signal, top, bottom, Math.max(2, halfLag - 1), halfLag + 1);
      const halfSeam = seamAmplitude > 0 ? autocorrelationPitch(seamSignal, top, bottom, Math.max(2, halfLag - 1), halfLag + 1) : { pitch: 0, strength: 0 };
      const fineStrength = Math.max(halfFine.strength, halfSeam.strength);
      const finePitch = halfSeam.strength >= halfFine.strength ? halfSeam.pitch : halfFine.pitch;
      let nativeHarmonic = false;
      const nativeTop = Math.max(0, Math.min(height - 1, Math.round(top / scaled.scale)));
      const nativeBottom = Math.max(0, Math.min(height - 1, Math.round(bottom / scaled.scale)));
      const nativeLeft = Math.max(0, Math.min(width - 1, Math.round(run.x0 / scaled.scale)));
      const nativeRight = Math.max(0, Math.min(width - 1, Math.round(run.x1 / scaled.scale)));
      const inset = run.family === 'black' ? 0.05 : 0.24;
      const bandLeftNative = Math.round(nativeLeft + (nativeRight - nativeLeft) * inset);
      const bandRightNative = Math.round(nativeRight - (nativeRight - nativeLeft) * inset);
      if (nativeBottom - nativeTop >= 18 && bandRightNative >= bandLeftNative + 2) {
        const nativeRow = new Float32Array(height);
        for (let y = nativeTop; y <= nativeBottom; y++) {
          let total = 0;
          for (let x = bandLeftNative; x <= bandRightNative; x++) {
            const offset = (y * width + x) * 4;
            total += 0.2126 * rgba[offset]! + 0.7152 * rgba[offset + 1]! + 0.0722 * rgba[offset + 2]!;
          }
          nativeRow[y] = total / (bandRightNative - bandLeftNative + 1);
        }
        const nativeSeam = new Float32Array(height);
        for (let y = nativeTop; y <= nativeBottom; y++) {
          const above = nativeRow[Math.max(nativeTop, y - 2)]!;
          const below = nativeRow[Math.min(nativeBottom, y + 2)]!;
          nativeSeam[y] = Math.max(0, (above + below) / 2 - nativeRow[y]!);
        }
        const nativeEstimate = autocorrelationPitch(nativeSeam, nativeTop, nativeBottom, 3, Math.max(4, Math.round((nativeBottom - nativeTop) / 3)));
        if (nativeEstimate.pitch >= 5 && nativeEstimate.strength >= 0.55 && nativeEstimate.pitch * 3 <= nativeBottom - nativeTop + 1) {
          const ratio = pitch / (nativeEstimate.pitch * scaled.scale);
          const harmonic = Math.round(ratio);
          nativeHarmonic = harmonic >= 2 && harmonic <= 4 && Math.abs(ratio - harmonic) <= harmonic * 0.12;
        }
      }
      downscaleAmbiguous = nativeHarmonic
        || (finePitch >= 4 && fineStrength >= 0.35 && fineStrength >= estimate.strength * 0.35)
        || (seamPeaks.length >= 2 && estimate.strength < 0.28);
    }
    let peakRows = rawPeaks;
    const edgeTolerance = Math.max(1, pitch * 0.15);
    peakRows = peakRows.filter(y => y >= top + pitch * 0.45 && (y <= bottom - minPeakDistance || y >= bottom - edgeTolerance));
    if (run.family === 'white') {
      const seamProfile = new Float32Array(workHeight);
      for (let y = top; y <= bottom; y++) {
        const row: number[] = [];
        for (let x = bandLeft; x <= bandRight; x++) row.push(lum[y * workWidth + x]!);
        row.sort((a, b) => a - b);
        const median = row[Math.floor(row.length / 2)]!;
        let dark = 0;
        for (let x = bandLeft; x <= bandRight; x++) if (lum[y * workWidth + x]! < median - Math.max(3, (maxLum - minLum) * 0.12)) dark++;
        seamProfile[y] = dark / bandWidth;
      }
      const seamRows = peaksOf(smoothProfile(seamProfile, 1), top, bottom, minPeakDistance, 0.05);
      if (seamRows.length >= 2) peakRows = seamRows;
    }
    const votes = familyVotes(mask, workWidth, innerLeft, innerRight, top, bottom);
    const signature = colorSignature(pixels, mask, workWidth, innerLeft, innerRight, top, bottom);
    const signatureFamily = familyOfSignature(signature);
    const interior = interiorStats(pixels, mask, workWidth, clues.bg, innerLeft, innerRight, top, bottom);
    const darkStripes = interior.chromaShare < 0.4 && interior.darkColumnShare >= 0.4 && interior.brightShare >= 0.08;
    const sparseFill = interior.fillShare < 0.5 || interior.maskedShare < 0.3;
    const family = darkStripes && (signatureFamily === 'white' || signatureFamily === 'unknown') ? 'mixed' as Family : signatureFamily;
    const strongFamilies = votes.sorted.filter(([family, count]) => CHROMA.includes(family) && votes.total > 0 && count / votes.total >= 0.22);
    const mixed = family === 'mixed' || strongFamilies.length >= 2;
    const colors = { family: mixed ? 'mixed' as Family : family, share: votes.total ? (votes.sorted[0]?.[1] ?? 0) / votes.total : 0 };
    const boundaryDepth = Math.max(2, Math.round(workHeight * 0.008));
    const bodyLum = median(Array.from(lumProfile.slice(top, bottom + 1)).filter(value => value > 0));
    const joinedSeam = interiorSeam(lum, workWidth, run.x0, run.x1, top, bottom, minimumWidth);
    const gapBelow = interruptedBeyond(pixels, workWidth, workHeight, innerLeft, innerRight, bottom, 1, signature.rgb, pitch);
    const gapAbove = interruptedBeyond(pixels, workWidth, workHeight, innerLeft, innerRight, top, -1, signature.rgb, pitch);
    const returnsBelow = bottom < workHeight - 2 && bandReturnsToBackground(pixels, workWidth, workHeight, innerLeft, innerRight, bottom, pitch);
    const layerPeaks = peaksOf(signal, top, bottom, Math.max(2, Math.round(pitch * 0.5)), 0.12);
    const lastLayerPeak = layerPeaks[layerPeaks.length - 1];
    const boundaryPhase = CHROMA.includes(run.family) && lastLayerPeak !== undefined ? ((bottom - lastLayerPeak) / pitch) % 1 : null;
    const adjacency = adjacentOffset(pixels, mask, workWidth, workHeight, run.x0, run.x1, run.family, top, bottom, weak ? Math.max(6, stackWidth * 0.09) : pitch, signature.rgb, claimed);
    const occluder = occluderBelow(pixels, workWidth, workHeight, run.x0, run.x1, innerLeft, innerRight, bottom, clues.bgLum, signature.rgb);
    const occludedBoundary = Boolean(interrupted || (gapBelow && !gapBelow.bright) || (gapAbove && !gapAbove.bright) || returnsBelow || adjacency || occluder || run.occluded || (boundaryPhase !== null && boundaryPhase < 0.3 && bottom - top > pitch * 2 && bottom < workHeight - 2));
    const fromPitch = Math.max(1, Math.round(stackHeight / pitch));
    const detectedPeaks = peakRows.length;
    const droppedPeaks = rawPeaks.filter(y => !peakRows.includes(y));
    const droppedPeak = droppedPeaks[0];
    const peakCeiling = Math.max(...peakRows.map(y => signal[y]!));
    const boundaryRecovery = run.family !== 'white' && !occludedBoundary && detectedPeaks >= 2 && droppedPeaks.length === 1 && droppedPeak !== undefined && fromPitch === detectedPeaks + 1 && droppedPeak > bottom - pitch * 0.75 && droppedPeak < bottom - edgeTolerance && signal[droppedPeak]! >= peakCeiling * 0.9;
    const fromPeaks = detectedPeaks + (boundaryRecovery ? 1 : 0);
    const repeatedSeams = fromPeaks >= 2;
    let count = Math.max(1, Math.min(999, weak ? fromPitch : run.family === 'black' ? Math.max(fromPitch, fromPeaks + (fromPeaks <= 3 ? 1 : 0)) : repeatedSeams ? Math.min(fromPeaks, fromPitch) : fromPitch));
    if (harmonicSeam) count = Math.max(1, Math.min(999, Math.round(stackHeight / seamPitch)));
    const disagreement = repeatedSeams ? Math.abs(fromPeaks - fromPitch) : Math.abs(fromPitch - Math.max(1, fromPeaks));

    let envelopeSpread = 0, silhouetteFill = 1;
    {
      const envelopeTops: number[] = [], envelopeBottoms: number[] = [];
      let filled = 0, cells = 0;
      for (let x = innerLeft; x <= innerRight; x++) {
        cells += stackHeight;
        let first = -1, last = -1;
        for (let y = top; y <= bottom; y++) {
          const i = y * workWidth + x;
          if (mask.values[i]) filled++;
          if (!mask.values[i] || FAMILIES[mask.families[i]!] !== run.family) continue;
          if (first < 0) first = y;
          last = y;
        }
        if (first < 0) continue;
        envelopeTops.push(first);
        envelopeBottoms.push(last);
      }
      if (envelopeTops.length >= 6) {
        envelopeSpread = Math.max(Math.max(...envelopeTops) - Math.min(...envelopeTops), Math.max(...envelopeBottoms) - Math.min(...envelopeBottoms));
        silhouetteFill = cells ? filled / cells : 1;
      }
    }
    const inconsistentSilhouette = envelopeSpread > Math.max(10, Math.round(stackHeight * 0.3)) || (stackWidth >= 40 && silhouetteFill < 0.78);

    const flags: StackFlag[] = [];
    if (mixed) flags.push('mixed_colors');
    if (darkStripes) flags.push('dark_stripes');
    if (sparseFill) flags.push('sparse_fill');
    if (strength < 0.22 || maxLum - minLum < 24) flags.push('low_contrast');
    if (!repeatedSeams) flags.push('no_layers');
    if (disagreement > 2 || (repeatedSeams && disagreement >= 1 && scaled.scale < 1)) flags.push('pitch_mismatch');
    if (seamMismatch && !flags.includes('pitch_mismatch')) flags.push('pitch_mismatch');
    if (downscaleAmbiguous && !flags.includes('pitch_mismatch')) flags.push('pitch_mismatch');
    if (nearEdge || top <= 1 || bottom >= workHeight - 2) flags.push('edge_cut');
    if (top > boundaryDepth && brightBoundary(pixels, workWidth, workHeight, innerLeft, innerRight, top, -1, boundaryDepth, bodyLum, clues.bgLum)) flags.push('reflection');
    if (bottom + boundaryDepth < workHeight && brightBoundary(pixels, workWidth, workHeight, innerLeft, innerRight, bottom, 1, boundaryDepth, bodyLum, clues.bgLum)) flags.push('reflection');
    if (gapBelow) flags.push(gapBelow.bright ? 'reflection' : 'occluded');
    if (gapAbove) flags.push(gapAbove.bright ? 'reflection' : 'occluded');
    if (returnsBelow) flags.push('occluded');
    if (boundaryPhase !== null && boundaryPhase < 0.2 && pitch >= 5 && bottom - top > pitch * 2 && bottom < workHeight - 2) flags.push('occluded');
    if (adjacency) flags.push('occluded');
    if (occluder) flags.push('occluded');
    if (run.occluded) flags.push('occluded');
    if (interrupted) flags.push('occluded');
    if (inconsistentSilhouette) flags.push('unseparated');
    if ((run.ambiguous || joinedSeam) && !flags.includes('unseparated')) flags.push('unseparated');

    const centroids: number[] = [];
    const step = Math.max(1, Math.round(stackHeight / 24));
    for (let y = top; y <= bottom; y += step) {
      let weight = 0, sum = 0;
      for (let x = innerLeft; x <= innerRight; x++) if (mask.values[y * workWidth + x]) { weight++; sum += x; }
      if (weight > (innerRight - innerLeft) * 0.25) centroids.push(sum / weight);
    }
    let tilt = 0;
    if (centroids.length >= 6) {
      const n = centroids.length, meanY = (n - 1) / 2;
      const meanX = centroids.reduce((a, b) => a + b, 0) / n;
      let numerator = 0, denominator = 0;
      for (let i = 0; i < n; i++) { numerator += (i - meanY) * (centroids[i]! - meanX); denominator += (i - meanY) ** 2; }
      tilt = denominator ? numerator / denominator : 0;
    }
    if (Math.abs(tilt) > stackWidth * 0.04) flags.push('tilted');

    let reflection = 0;
    if (bottom + 4 < workHeight) {
      const products: number[] = [];
      for (let k = 1; k <= Math.min(12, bottom - top); k++) products.push((lumProfile[Math.max(0, bottom - k)]! - maxLum) * (lumProfile[Math.min(workHeight - 1, bottom + k)]! - maxLum));
      const mean = products.reduce((a, b) => a + b, 0) / products.length;
      const variance = products.reduce((a, b) => a + (b - mean) ** 2, 0) / products.length;
      reflection = variance > 0 ? mean / Math.sqrt(variance) : 0;
    }
    if (reflection > 45) flags.push('reflection');

    const scale = scaled.scale;
    const overlapping = found.some(other => {
      const a = other.stack.bbox;
      const overlapX = Math.max(0, Math.min((a.x + a.width) * scale, run.x0 + stackWidth) - Math.max(a.x * scale, run.x0));
      return overlapX > stackWidth * 0.25;
    });
    if (overlapping) flags.push('unseparated');
    if (aspect < 0.8 && strength < 0.32) flags.push('top_down');

    let confidence: StackConfidence = 'medium';
    if (mixed || flags.includes('low_contrast') || disagreement > 2 || (disagreement > 1 && fromPeaks < 3) || (repeatedSeams && disagreement >= 1 && scaled.scale < 1) || flags.includes('tilted')) confidence = 'medium';
    if (mixed && (disagreement > 2 || flags.includes('low_contrast') || flags.includes('tilted'))) confidence = 'low';
    if (flags.includes('top_down') || (flags.includes('reflection') && mixed)) confidence = 'low';
    if (flags.includes('reflection') || flags.includes('edge_cut') || flags.includes('unseparated') || sparseFill) confidence = 'low';
    if (seamMismatch) confidence = 'low';
    if (!repeatedSeams) confidence = 'low';
    if (darkStripes) confidence = 'low';
    if (strength < 0.16) confidence = 'low';
    if (flags.includes('occluded') || flags.includes('reflection')) confidence = 'low';
    if (run.forceLow) { confidence = 'low'; flags.push('top_down', 'mixed_colors', 'occluded'); }
    if (scaled.scale < 0.7 && repeatedSeams && confidence !== 'low') {
      const fine = pitch > minPitch ? autocorrelationPitch(signal, top, bottom, 2, Math.max(2, Math.round(pitch) - 1)) : { pitch: 0, strength: 0 };
      const aliased = fine.pitch >= 2 && fine.strength >= 0.5 && pitch / fine.pitch >= 1.7;
      if (aliased || strength < 0.5) { confidence = 'low'; if (!flags.includes('pitch_mismatch')) flags.push('pitch_mismatch'); }
    }
    if (scaled.scale < 0.7 && confidence !== 'low' && ((pitch <= 10 && count >= 5) || (pitch > 10 && disagreement > 0))) { confidence = 'low'; if (!flags.includes('pitch_mismatch')) flags.push('pitch_mismatch'); }

    if (scaled.scale <= 0.5 && repeatedSeams && confidence !== 'low' && count <= 6) { confidence = 'low'; if (!flags.includes('pitch_mismatch')) flags.push('pitch_mismatch'); }
    if (flags.length > 0) confidence = 'low';
    const edgeFragment = run.forceLow && flags.includes('edge_cut') && stackWidth < workWidth * 0.1;
    if (edgeFragment) continue;
    const weakSupport = !repeatedSeams && (sparseFill || (run.forceLow && (stackWidth < workWidth * 0.08 || interior.fillShare < 0.7)) || (strength < 0.2 && interior.fillShare < 0.65));
    if (weakSupport) continue;
    const pitchRatio = fromPeaks > 0 ? fromPitch / fromPeaks : 0;
    const ambiguousPitch = !nearEdge && fromPeaks >= 3 && pitchRatio > 1.6 && pitchRatio < 4.1;
    const implausiblePitch = run.forceLow && fromPeaks >= 2 && pitchRatio > 4.1;
    const unreliable = (flags.includes('reflection') && (mixed || flags.includes('top_down')))
      || (flags.includes('top_down') && !repeatedSeams)
      || (sparseFill && !repeatedSeams)
      || ambiguousPitch
      || implausiblePitch;
    if (unreliable) continue;

    const inv = 1 / scaled.scale;
    const bbox: StackBox = { x: Math.round(run.x0 * inv), y: Math.round(top * inv), width: Math.round(stackWidth * inv), height: Math.round(stackHeight * inv) };
    found.push({
      area: stackWidth * stackHeight,
      aspect,
      mixed,
      stack: {
        id: `stack-${found.length + 1}`,
        label: `Stack ${found.length + 1}`,
        colorFamily: colors.family,
        swatchHex: hex(signature.rgb),
        bbox,
        seamYs: (harmonicSeam ? seamPeaks : peakRows).map(y => Math.round(y * inv)),
        rawCount: Math.max(1, Math.min(999, count)),
        confidence,
        flags: [...new Set(flags)],
      },
    });
  }

  for (let index = 0; index < found.length; index++) {
    for (let other = index + 1; other < found.length; other++) {
      const left = found[index]!.stack.bbox;
      const right = found[other]!.stack.bbox;
      const gap = Math.max(right.x, left.x) - Math.min(right.x + right.width, left.x + left.width);
      const adjacency = Math.max(4, Math.round(Math.min(left.width, right.width) * 0.2));
      const verticallyAligned = Math.abs(left.y - right.y) <= Math.max(3, Math.round(Math.max(left.height, right.height) * 0.12))
        && Math.abs(left.y + left.height - (right.y + right.height)) <= Math.max(3, Math.round(Math.max(left.height, right.height) * 0.12));
      const asymmetric = Math.min(left.width, right.width) / Math.max(left.width, right.width) < 0.5;
      if (gap > adjacency || gap < -2 || !verticallyAligned || !asymmetric || found[index]!.stack.colorFamily !== found[other]!.stack.colorFamily) continue;
      for (const item of [found[index]!, found[other]!]) {
        if (!item.stack.flags.includes('unseparated')) item.stack.flags.push('unseparated');
        item.stack.confidence = 'low';
      }
    }
  }
  const kept = suppressDuplicates(found);
  kept.sort((a, b) => a.stack.bbox.x - b.stack.bbox.x);
  return kept.map((item, index) => ({ ...item.stack, id: `stack-${index + 1}`, label: `Stack ${index + 1}` }));
}
