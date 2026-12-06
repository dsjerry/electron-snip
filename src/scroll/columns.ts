/**
 * 固定列检测：选区里的**固定 UI**（position: fixed / sticky 的侧边栏、悬浮
 * 按钮、页面留白）在每一帧里都一模一样。它们有两个害处：
 *
 * 1. **把拼接锚点带偏**：固定列的行在帧间**逐像素相同**，是完美的「匹配位」。
 *    拼接器一旦选中固定列那几行当锚点，就会「对」到侧栏上，追加出来的行
 *    全是重复内容（长图里同一张卡片连出三张就是这么来的）；固定列占比大时
 *    更是每一帧都失配 —— 长图根本长不大。
 * 2. **被原样拼进长图**：每滚一步，固定列就跟着重复一段。
 *
 * 办法：比较相邻两帧，统计**每一列**累计动过多少（相邻帧的像素差）。
 * 动过的列 = 滚动内容；一动不动的列 = 固定 UI。首尾两段不动的列切掉，
 * 剩下的就是滚动内容 —— 拼长图只用它，固定 UI 自然既不会带偏锚点，也不会
 * 被重复拼进去。
 */

/** 行采样步长（按行采样够用：固定 UI 是整列不动，不是某几行不动） */
const ROW_SAMPLE_STEP = 4;
/** 列的运动量门槛（每通道平均差）—— 抓屏对静止内容是确定性的，差值就是 0 */
export const COLUMN_MOTION_EPSILON = 0.5;
/** 滚动内容至少要占这么宽（比例），否则不切 —— 防止误判成「只有一小块在动」 */
export const MIN_SCROLL_SPAN_FRACTION = 0.2;

/**
 * 累计每列的运动量（每列取历史最大值：一列只要动过一次就算滚动内容）。
 * `motion` 的长度 = 帧宽；调用方负责在宽度变化时重建。
 */
export function accumulateColumnMotion(
  motion: Float32Array,
  prev: Uint8ClampedArray,
  cur: Uint8ClampedArray,
  width: number,
  height: number,
): void {
  const rowBytes = width * 4;
  for (let y = 0; y < height; y += ROW_SAMPLE_STEP) {
    const base = y * rowBytes;
    for (let x = 0; x < width; x++) {
      const i = base + x * 4;
      const d =
        (Math.abs(prev[i] - cur[i]) + Math.abs(prev[i + 1] - cur[i + 1]) + Math.abs(prev[i + 2] - cur[i + 2])) / 3;
      if (d > motion[x]) motion[x] = d;
    }
  }
}

/** 滚动内容的列范围 [left, right)；切掉首尾两段固定列。 */
export function scrollingSpan(
  motion: Float32Array,
  width: number,
  minFraction: number = MIN_SCROLL_SPAN_FRACTION,
): { left: number; right: number } | null {
  let left = 0;
  while (left < width && motion[left] <= COLUMN_MOTION_EPSILON) left++;
  if (left >= width) return null; // 一列都没动 —— 页面没在滚，别乱切
  let right = width - 1;
  while (right > left && motion[right] <= COLUMN_MOTION_EPSILON) right--;
  if (right - left + 1 < width * minFraction) return null; // 动得太窄，不切
  return { left, right: right + 1 };
}

/** 按列范围裁一帧（行拷贝）。 */
export function cropColumns(
  strip: Uint8ClampedArray,
  width: number,
  height: number,
  left: number,
  right: number,
): { pixels: Uint8ClampedArray; width: number; height: number } {
  const w = Math.max(1, right - left);
  const rowBytes = width * 4;
  const out = new Uint8ClampedArray(w * height * 4);
  const src = left * 4;
  const dst = w * 4;
  for (let r = 0; r < height; r++) {
    out.set(strip.subarray(r * rowBytes + src, r * rowBytes + src + dst), r * dst);
  }
  return { pixels: out, width: w, height };
}

/** 一帧（RGBA 条带）。 */
export interface StripFrame {
  pixels: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * 固定列裁剪器：把选区里的固定 UI（sticky 侧边栏 / 悬浮按钮 / 页面留白）从
 * 拼图里摘出去。
 *
 * 固定列在帧间一动不动，两个害处：
 * - **带偏锚点**：它们是逐像素相同的「完美匹配位」，拼接器一旦选中固定列
 *   那几行当锚点，就会对到侧栏上 —— 长图里同一张卡片连出三张就是这么来的；
 *   固定列占比大时更是每一帧都失配，长图根本长不大。
 * - **被重复拼进长图**：每滚一步，固定列就跟着重复一段。
 *
 * 做法：比较相邻两帧，统计每列累计动过多少；动过的列 = 滚动内容，一动不动的
 * 列 = 固定 UI；首尾两段固定列切掉，剩下就是滚动内容。
 *
 * 范围要等**第一对运动帧**才能定（静止时所有列都不动，统计不出东西），所以
 * 定下来之前的帧先缓冲 —— 定下来后统一裁剪再交给拼接器，宽度从头到尾一致。
 */
export class ColumnCropper {
  private prev: Uint8ClampedArray | null = null;
  private motion: Float32Array | null = null;
  private span: { left: number; right: number } | null = null;
  private pending: StripFrame[] = [];
  /** 范围还没定时的最新一帧（页面没滚动时兜底导出用） */
  private latest: StripFrame | null = null;

  /** 当前滚动内容的列范围；null = 还没定 */
  get scrollSpan(): { left: number; right: number } | null {
    return this.span;
  }

  /** 还没定范围时的最新一帧 */
  get fallback(): StripFrame | null {
    return this.latest;
  }

  /**
   * 收一帧，返回**可以交给拼接器**的帧（已裁剪）。
   * 范围还没定 → 返回空数组，这一帧先缓冲。
   */
  push(frame: StripFrame): StripFrame[] {
    const prev = this.prev;
    this.prev = frame.pixels;
    this.latest = frame;
    if (!this.span) {
      this.pending.push(frame);
      if (prev && prev.length === frame.pixels.length) {
        // 只在画面真的在动时统计 —— 静止时所有列都不动，统计不出任何东西
        if (columnDiff(prev, frame.pixels, frame.width, frame.height) > COLUMN_MOTION_EPSILON) {
          if (!this.motion || this.motion.length !== frame.width) {
            this.motion = new Float32Array(frame.width);
          }
          accumulateColumnMotion(this.motion, prev, frame.pixels, frame.width, frame.height);
          const span = scrollingSpan(this.motion, frame.width);
          if (span) {
            this.span = span;
            // 缓冲的帧统一裁剪后交出去（宽度一致，拼接器才认）
            const out = this.pending.map((f) => cropColumns(f.pixels, f.width, f.height, span.left, span.right));
            this.pending = [];
            return out;
          }
        }
      }
      return [];
    }
    return [cropColumns(frame.pixels, frame.width, frame.height, this.span.left, this.span.right)];
  }
}

/** 两帧的像素差（每通道均值）—— 只用来判断「画面动没动」。 */
function columnDiff(
  prev: Uint8ClampedArray,
  cur: Uint8ClampedArray,
  width: number,
  height: number,
  sample = 4,
): number {
  let sum = 0;
  let n = 0;
  const rowBytes = width * 4;
  for (let y = 0; y < height; y += sample) {
    const base = y * rowBytes;
    for (let x = 0; x < width; x += sample) {
      const i = base + x * 4;
      sum += Math.abs(prev[i] - cur[i]) + Math.abs(prev[i + 1] - cur[i + 1]) + Math.abs(prev[i + 2] - cur[i + 2]);
      n += 3;
    }
  }
  return n > 0 ? sum / n : 0;
}
