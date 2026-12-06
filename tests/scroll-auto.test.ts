import { describe, expect, it } from 'vitest';
import {
  alignFrame,
  appendRange,
  estimateStickyBottom,
  frameDiff,
  MATCH_THRESHOLD,
  MATCH_THRESHOLD_MOVING,
  PROBE_ROWS,
  rowSig,
  selectAnchor,
  STABLE_EPSILON,
  updateStickyBand,
  type AccView,
} from '../src/scroll/match';
import { shouldInjectAutoScroll } from '../src/scroll/window';

/**
 * 长图自动滚动：注入节奏与抓帧节奏的关系。
 *
 * 固定定时器注入有个致命问题：注入比抓帧快（整屏 Retina 抓屏要几百毫秒，
 * 而定时器是 500ms 一注）时，上一步还没被抓到就被下一步顶掉了 —— 内容在两次
 * 抓帧之间滚出视口，锚点没了，每一帧都被拼接器当成失配丢掉，长图永远停在
 * 初始那点内容。改成「内容停稳了才注下一步」，注入节奏就跟抓帧节奏绑死了。
 */

const W = 64;
const H = 300;

function pixel(r: number, x: number): [number, number, number] {
  return [(r * 7 + x * 13) & 255, (r * 3 + x * 29 + (r >> 4)) & 255, (r * r + x * 5) & 255];
}

function makePage(rows: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(rows * W * 4);
  for (let r = 0; r < rows; r++) {
    for (let x = 0; x < W; x++) {
      const [R, G, B] = pixel(r, x);
      const i = (r * W + x) * 4;
      data[i] = R;
      data[i + 1] = G;
      data[i + 2] = B;
      data[i + 3] = 255;
    }
  }
  return data;
}

/** 视口帧：页面从 top 开始的内容；frac 非零时行是相邻两行的混合（亚像素滚动） */
function frameAt(page: Uint8ClampedArray, top: number, h: number, frac = 0): Uint8ClampedArray {
  const out = new Uint8ClampedArray(h * W * 4);
  const base = Math.floor(top);
  for (let r = 0; r < h; r++) {
    const a = (base + r) * W * 4;
    const b = (base + r + 1) * W * 4;
    for (let i = 0; i < W * 4; i += 4) {
      out[r * W * 4 + i] = page[a + i] * (1 - frac) + page[b + i] * frac;
      out[r * W * 4 + i + 1] = page[a + i + 1] * (1 - frac) + page[b + i + 1] * frac;
      out[r * W * 4 + i + 2] = page[a + i + 2] * (1 - frac) + page[b + i + 2] * frac;
      out[r * W * 4 + i + 3] = 255;
    }
  }
  return out;
}

/** 与渲染端 frame handler 同构的拼接器（含「画面在动时收紧阈值」） */
function stitcher(h: number) {
  let acc: AccView | null = null;
  let prev: Uint8ClampedArray | null = null;
  let stickyF = 0;
  const cap = Math.floor(h / 3);
  const appendTo = (strip: Uint8ClampedArray, srcRow: number, count: number): void => {
    const next = new Uint8ClampedArray((acc!.height + count) * W * 4);
    next.set(acc!.data);
    next.set(strip.subarray(srcRow * W * 4, (srcRow + count) * W * 4), acc!.height * W * 4);
    acc!.data = next;
    for (let r = 0; r < count; r++) acc!.sigs.push(rowSig(strip, srcRow + r, W));
    acc!.height += count;
  };
  return {
    feed(strip: Uint8ClampedArray): void {
      const motion = prev ? frameDiff(prev, strip, W, h) : 0;
      const moving = motion > STABLE_EPSILON;
      const bandEst = moving && prev ? estimateStickyBottom(prev, strip, W, h, cap) : null;
      const first = prev;
      prev = strip;
      if (!acc) {
        if (!first || !moving) return;
        stickyF = Math.min(cap, Math.max(stickyF, bandEst ?? 0));
        acc = { data: new Uint8ClampedArray(0), width: W, height: 0, sigs: [] };
        appendTo(first, 0, h - stickyF);
      }
      const contentHeight = h - stickyF;
      const stripSigs: Float32Array[] = [];
      for (let r = 0; r < contentHeight; r++) stripSigs.push(rowSig(strip, r, W));
      const probe = selectAnchor(acc.sigs, acc.height, PROBE_ROWS);
      if (!probe) return;
      const limit = moving ? MATCH_THRESHOLD_MOVING : MATCH_THRESHOLD;
      const { bestT, best } = alignFrame(acc, probe, strip, stripSigs, contentHeight);
      if (best > limit) return;
      const { start, rows } = appendRange(acc.height, probe.anchor, bestT, contentHeight);
      if (rows > 0) {
        appendTo(strip, start, rows);
        if (bandEst !== null) stickyF = updateStickyBand(stickyF, bandEst, rows, cap);
      }
    },
    get acc(): AccView | null {
      return acc;
    },
  };
}

describe('自动滚动：注入时机', () => {
  it('内容停稳了才注下一步', () => {
    expect(
      shouldInjectAutoScroll({
        settled: true,
        now: 1000,
        lastInjectAt: 0,
        minIntervalMs: 300,
        settleTimeoutMs: 1500,
      }),
    ).toBe(true);
  });

  it('内容还在动（动画中间）时不注 —— 否则内容会滚出视口，锚点就没了', () => {
    expect(
      shouldInjectAutoScroll({
        settled: false,
        now: 1000,
        lastInjectAt: 0,
        minIntervalMs: 300,
        settleTimeoutMs: 1500,
      }),
    ).toBe(false);
  });

  it('内容一直不停稳（页面自己在滚）时用超时兜底', () => {
    expect(
      shouldInjectAutoScroll({
        settled: false,
        now: 2000,
        lastInjectAt: 0,
        minIntervalMs: 300,
        settleTimeoutMs: 1500,
      }),
    ).toBe(true);
  });

  it('两次注入之间至少隔一个最小间隔', () => {
    expect(
      shouldInjectAutoScroll({
        settled: true,
        now: 100,
        lastInjectAt: 0,
        minIntervalMs: 300,
        settleTimeoutMs: 1500,
      }),
    ).toBe(false);
  });
});

describe('自动滚动：平滑滚动动画的中间帧', () => {
  const PAGE_ROWS = 4000;
  const page = makePage(PAGE_ROWS);

  it('动画中间帧（相邻两行的混合）不拼进长图 —— 否则留下一条条鬼影带', () => {
    const s = stitcher(H);
    // 先来一帧静止的，建立累积缓冲
    s.feed(frameAt(page, 0, H));
    s.feed(frameAt(page, 0, H));
    // 动画中间帧：内容停在 100.5 行（两行的混合）
    s.feed(frameAt(page, 100, H, 0.5));
    // 停稳后的帧
    s.feed(frameAt(page, 120, H));
    const acc = s.acc!;
    // 累积缓冲里不能出现混合行：每一行都要能在页面里找到（混合行找不到）
    const rows = new Set<string>();
    for (let r = 0; r < acc.height; r++) {
      rows.add(Array.from(acc.data.subarray(r * W * 4, (r + 1) * W * 4)).join(','));
    }
    // 页面里出现过的行数（去重后）应与累积缓冲里的行数一致 —— 没有多出来的鬼影行
    const pageRows = new Set<string>();
    for (let r = 0; r < PAGE_ROWS; r++) {
      pageRows.add(Array.from(page.subarray(r * W * 4, (r + 1) * W * 4)).join(','));
    }
    for (const key of rows) expect(pageRows.has(key)).toBe(true);
  });
});
