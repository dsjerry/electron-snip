import { describe, expect, it } from 'vitest';
import {
  accumulateColumnMotion,
  COLUMN_MOTION_EPSILON,
  ColumnCropper,
  cropColumns,
  scrollingSpan,
} from '../src/scroll/columns';

/**
 * 固定列（sticky 侧边栏 / 悬浮按钮 / 页面留白）检测。
 *
 * 固定 UI 在帧间一动不动：既是完美的「匹配位」（会把拼接锚点带偏，长图里
 * 同一张卡片连出三张），又会被原样拼进长图、每滚一步重复一段。摘掉它们，
 * 拼长图只用滚动内容。
 */

const W = 96;
const H = 120;
/** 侧栏占的列数（0..SIDEBAR_W-1） */
const SIDEBAR_W = 30;

function pixel(r: number, x: number): [number, number, number] {
  return [(r * 7 + x * 13) & 255, (r * 3 + x * 29 + (r >> 4)) & 255, (r * r + x * 5) & 255];
}

/** 帧：左侧固定侧栏（内容不随 top 变）+ 右侧滚动内容 */
function frame(top: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(H * W * 4);
  for (let r = 0; r < H; r++) {
    for (let x = 0; x < W; x++) {
      const i = (r * W + x) * 4;
      const [R, G, B] = x < SIDEBAR_W ? pixel(r + 5000, x) : pixel(top + r, x);
      out[i] = R;
      out[i + 1] = G;
      out[i + 2] = B;
      out[i + 3] = 255;
    }
  }
  return out;
}

describe('固定列检测', () => {
  it('固定列运动量为 0，滚动列运动量显著', () => {
    const motion = new Float32Array(W);
    accumulateColumnMotion(motion, frame(0), frame(40), W, H);
    for (let x = 0; x < SIDEBAR_W; x++) expect(motion[x]).toBeLessThanOrEqual(COLUMN_MOTION_EPSILON);
    for (let x = SIDEBAR_W; x < W; x++) expect(motion[x]).toBeGreaterThan(COLUMN_MOTION_EPSILON);
  });

  it('scrollingSpan：切掉首尾的固定列', () => {
    const motion = new Float32Array(W);
    accumulateColumnMotion(motion, frame(0), frame(40), W, H);
    const span = scrollingSpan(motion, W);
    expect(span).not.toBeNull();
    expect(span!.left).toBe(SIDEBAR_W);
    expect(span!.right).toBe(W);
  });

  it('scrollingSpan：页面没在滚（一列都没动）时不切', () => {
    const motion = new Float32Array(W);
    accumulateColumnMotion(motion, frame(0), frame(0), W, H);
    expect(scrollingSpan(motion, W)).toBeNull();
  });

  it('scrollingSpan：只有很窄一列在动时不切（避免误判）', () => {
    const motion = new Float32Array(W);
    motion[40] = 10;
    expect(scrollingSpan(motion, W)).toBeNull();
  });

  it('cropColumns：按列范围裁出内容区', () => {
    const f = frame(0);
    const out = cropColumns(f, W, H, SIDEBAR_W, W);
    expect(out.width).toBe(W - SIDEBAR_W);
    expect(out.height).toBe(H);
    // 第 0 行裁出来的就是原帧第 SIDEBAR_W 列起的内容
    for (let i = 0; i < (W - SIDEBAR_W) * 4; i++) {
      expect(out.pixels[i]).toBe(f[SIDEBAR_W * 4 + i]);
    }
  });
});

describe('ColumnCropper：范围未定前缓冲，定下来后统一裁剪', () => {
  it('第一对运动帧之后定下范围，缓冲的帧一并裁剪输出', () => {
    const cropper = new ColumnCropper();
    // 静止的两帧：范围还定不了，什么都不输出
    expect(cropper.push({ pixels: frame(0), width: W, height: H })).toEqual([]);
    expect(cropper.push({ pixels: frame(0), width: W, height: H })).toEqual([]);
    // 画面动起来 → 定下范围 → 缓冲的帧（含当前帧）一起裁剪输出
    const out = cropper.push({ pixels: frame(40), width: W, height: H });
    expect(out.length).toBe(3);
    for (const f of out) expect(f.width).toBe(W - SIDEBAR_W);
    expect(cropper.scrollSpan).toEqual({ left: SIDEBAR_W, right: W });
  });

  it('范围定下来之后，每帧都按同一范围裁剪（宽度必须一致）', () => {
    const cropper = new ColumnCropper();
    cropper.push({ pixels: frame(0), width: W, height: H });
    cropper.push({ pixels: frame(40), width: W, height: H });
    const out = cropper.push({ pixels: frame(80), width: W, height: H });
    expect(out.length).toBe(1);
    expect(out[0].width).toBe(W - SIDEBAR_W);
  });

  it('页面一直没滚：没有裁剪结果，但兜底帧可用', () => {
    const cropper = new ColumnCropper();
    expect(cropper.push({ pixels: frame(0), width: W, height: H })).toEqual([]);
    expect(cropper.fallback).not.toBeNull();
    expect(cropper.fallback!.width).toBe(W);
  });
});
