import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMain } from 'electron';

vi.mock('electron', async () => (await import('./helpers/fake-electron')).electronMock);
vi.mock('get-windows', async () => ({ openWindows: (await import('./helpers/fake-electron')).openWindows }));

import { createSnipper } from '../src/main/snipper';
import { CH } from '../src/shared/channels';
import type { PickOptions, SnipOptions, Snipper } from '../src/types';
import {
  createFakeIpcMain,
  createHostWindow,
  gateDisplay,
  resetState,
  screenListenerCount,
  state,
  type FakeIpcMain,
  type FakeWebContents,
  type FakeWindow,
} from './helpers/fake-electron';

/**
 * 主进程会话状态机的回归测试（`src/main/snipper.ts`）。
 *
 * 这里覆盖的是「异步时序」那一类缺陷：分批抓屏的收尾链跨会话、启动期并发、
 * pick 移交不等其余屏、install 重入、IPC 发送方校验、dispose 后仍冒出会话。
 * 全部靠假 electron + 抓屏闸门构造时序，不碰真实屏幕与子进程。
 */

const silentLogger = { log: (): void => {}, warn: (): void => {}, error: (): void => {} };
const snippers: Snipper[] = [];

function makeSnipper(overrides: Partial<SnipOptions> = {}): { snipper: Snipper; ipc: FakeIpcMain } {
  const snipper = createSnipper({
    preloadPath: '/fake/preload.cjs',
    rendererDir: '/fake/renderer',
    // 窗口吸附会起 64ms 轮询（真子进程），会话逻辑的测试不需要
    windowSnap: false,
    logger: silentLogger,
    ...overrides,
  });
  snippers.push(snipper);
  const ipc = createFakeIpcMain();
  snipper.install(ipc as unknown as IpcMain);
  return { snipper, ipc };
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

async function settle(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) await tick();
}

/** 包内创建的窗口（遮罩 / 贴图），测试自己建的宿主窗口叫 `host*` / `foreign`。 */
const packageWindows = (): FakeWindow[] => state.windows.filter((w) => w.name.startsWith('auto'));
const firstSender = (): FakeWebContents => packageWindows()[0].webContents;

/** 模拟渲染进程起来：每个遮罩都调一次 overlay:ready。 */
function readyAll(ipc: FakeIpcMain): void {
  for (const w of packageWindows()) ipc.invoke(CH.overlayReady, w.webContents);
}

/** 在遮罩上按下 → 移动光标 → 松手，画出一个选区。 */
function drag(ipc: FakeIpcMain, from: { x: number; y: number }, to: { x: number; y: number }): void {
  const sender = firstSender();
  state.cursor = { ...from };
  ipc.invoke(CH.overlayInput, sender, { kind: 'down' });
  state.cursor = { ...to };
  ipc.invoke(CH.overlayInput, sender, { kind: 'up' });
}

interface ComposePayload {
  kind: string;
  data: { shots: { displayId: number }[] };
}

function composeSent(): ComposePayload | undefined {
  for (const w of packageWindows()) {
    const hit = w.webContents.sent.find((s) => s.channel === CH.overlayCompose);
    if (hit) return hit.payload as ComposePayload;
  }
  return undefined;
}

beforeEach(() => {
  resetState();
});

afterEach(() => {
  for (const s of snippers.splice(0)) s.dispose();
});

describe('起会话', () => {
  it('启动期间重复触发只起一个会话', async () => {
    const states: boolean[] = [];
    const { snipper } = makeSnipper({ onStateChange: (v) => states.push(v) });
    const host = createHostWindow('host');
    const gate = gateDisplay(1); // 主屏卡住 → 第一次触发停在抓屏途中（窗口已藏、会话未落地）

    const first = snipper.start();
    await tick();
    const second = snipper.start(); // 启动中 → 必须忽略
    gate.resolve();
    await Promise.all([first, second]);
    await settle();

    expect(state.captureCalls).toHaveLength(2); // 每块屏一次；并发抓屏会是 4 次
    expect([...state.captureCalls].sort()).toEqual([1, 2]);
    expect(packageWindows()).toHaveLength(2); // 每块屏一个遮罩
    expect(host.hideCount).toBe(1); // 第二次 hideOwnWindows 会覆盖记录，宿主窗口就再也回不来
    expect(states).toEqual([true]);
  });

  it('抓屏途中 dispose：会话作废，不再创建遮罩窗口', async () => {
    const states: boolean[] = [];
    const { snipper } = makeSnipper({ onStateChange: (v) => states.push(v) });
    const gate = gateDisplay(1); // 主屏卡住 → 会话还没落地

    const started = snipper.start();
    await tick();
    expect(states).toEqual([true]);

    snipper.dispose();
    gate.resolve();
    await started;

    expect(packageWindows()).toHaveLength(0); // dispose 之后不许再冒遮罩
    expect(states).toEqual([true, false]); // onStateChange(true) 要配平
  });
});

describe('分批抓屏的收尾链', () => {
  it('取消后立刻重开：旧链不清掉新会话的 pendingRest', async () => {
    const { snipper, ipc } = makeSnipper();
    createHostWindow('host');

    const gateA = gateDisplay(2); // 会话 A 的其余屏
    await snipper.start();
    readyAll(ipc);
    snipper.cancel('test');

    const gateB = gateDisplay(2); // 会话 B 的其余屏
    await snipper.start();
    readyAll(ipc);

    // 旧链落地：不能把 B 的 pendingRest 清成 null
    gateA.resolve();
    await settle();

    drag(ipc, { x: 10, y: 10 }, { x: 60, y: 40 });
    ipc.invoke(CH.overlayInput, firstSender(), { kind: 'enter' }); // 双击 / Enter = 复制 → 要等其余屏
    await settle();
    expect(composeSent()).toBeUndefined();

    gateB.resolve();
    await settle();

    const compose = composeSent();
    expect(compose).toBeDefined();
    // 晚到的那块屏也在拼接数据里（旧链清掉 pendingRest 的话这里只有一块）
    expect(compose?.data.shots.map((s) => s.displayId).sort()).toEqual([1, 2]);
  });

  it('新会话还在抓屏时，旧链不能把宿主窗口放回来', async () => {
    const { snipper, ipc } = makeSnipper();
    const host = createHostWindow('host');

    const gateA = gateDisplay(2);
    await snipper.start();
    readyAll(ipc);
    snipper.cancel('test');
    expect(host.visible).toBe(true); // 取消后宿主窗口已恢复

    const gatePrimary = gateDisplay(1); // 会话 B 的主屏卡住 → session 尚未落地
    const started = snipper.start();
    await tick();
    expect(host.visible).toBe(false); // B 已经把宿主窗口藏了

    gateA.resolve(); // 旧链落地，此时 session 还是 null
    await settle();
    expect(host.visible).toBe(false); // 放回来就会被截进 B 的截图

    gatePrimary.resolve();
    await started;
    expect(packageWindows().length).toBeGreaterThan(0);
  });
});

describe('pick 移交', () => {
  it('等其余屏落地后再移交，且只移交一次', async () => {
    const onPick = vi.fn<PickOptions['onPick']>();
    const { snipper, ipc } = makeSnipper();
    const gate = gateDisplay(2);

    await snipper.pick({ onPick });
    readyAll(ipc);

    // 选区画在**还没抓完**的第二块屏上
    drag(ipc, { x: 250, y: 10 }, { x: 350, y: 60 });
    const sender = firstSender();
    ipc.invoke(CH.overlayInput, sender, { kind: 'enter' });
    ipc.invoke(CH.overlayInput, sender, { kind: 'enter' }); // 重复确认：不能移交两次
    await settle();
    expect(onPick).not.toHaveBeenCalled(); // 不等其余屏的话这里就静默失败了

    gate.resolve();
    await settle();

    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick.mock.calls[0][0].shot.displayId).toBe(2);
    snipper.release();
  });
});

describe('install', () => {
  it('可重入，卸载幂等且被顶替后是空操作', () => {
    const snipper = createSnipper({
      preloadPath: '/fake/preload.cjs',
      rendererDir: '/fake/renderer',
      windowSnap: false,
      logger: silentLogger,
    });
    snippers.push(snipper);
    const ipc = createFakeIpcMain();
    // installIpc 注册的 15 条通道：overlay 12 条 + pin 3 条
    const CHANNELS = 15;

    const off1 = snipper.install(ipc as unknown as IpcMain);
    expect(ipc.size()).toBe(CHANNELS);
    expect(screenListenerCount('display-metrics-changed')).toBe(1);

    const off2 = snipper.install(ipc as unknown as IpcMain); // 旧的已摘，不会抛 “second handler”
    expect(ipc.size()).toBe(CHANNELS);
    expect(screenListenerCount('display-metrics-changed')).toBe(1); // 监听器没堆两层

    off1(); // 已被顶替 → 空操作，不能把 off2 的注册摘掉
    expect(ipc.size()).toBe(CHANNELS);

    off2();
    expect(ipc.size()).toBe(0);
    expect(screenListenerCount('display-metrics-changed')).toBe(0);

    off2(); // 幂等
    expect(ipc.size()).toBe(0);
  });
});

describe('IPC 发送方校验', () => {
  it('非自家窗口的 IPC 一律拒绝，自家遮罩照常生效', async () => {
    const { snipper, ipc } = makeSnipper();
    await snipper.start();
    readyAll(ipc);

    const foreign = createHostWindow('foreign');
    expect(ipc.invoke(CH.pinBoot, foreign.webContents)).toBeNull(); // 整屏截图不能被读走
    expect(await ipc.invoke(CH.pinAction, foreign.webContents, { kind: 'close' })).toEqual({
      ok: false,
      error: '非本包窗口',
    });
    expect(foreign.destroyed).toBe(false);
    expect(
      await ipc.invoke(CH.overlayExport, foreign.webContents, { kind: 'copy', png: new Uint8Array([1, 2, 3]) }),
    ).toEqual({ ok: false, error: '非本包窗口' });
    expect(await ipc.invoke(CH.overlayCopyText, foreign.webContents, { text: 'x' })).toEqual({
      ok: false,
      error: '非本包窗口',
    });
    expect(state.clipboardTexts).toEqual([]);
    expect(state.clipboardImages).toBe(0);

    // 正向对照：自家遮罩的同一批通道照常生效
    const own = packageWindows()[0];
    ipc.invoke(CH.overlayTool, own.webContents, { tool: 'rect' });
    const last = own.webContents.sent.filter((s) => s.channel === CH.overlaySelection).pop();
    expect((last?.payload as { activeTool: string }).activeTool).toBe('rect');
  });
});
