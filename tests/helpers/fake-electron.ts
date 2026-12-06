/**
 * 主进程会话逻辑的测试替身：假 `electron` + 假 `get-windows`。
 *
 * 只实现 `src/main/**` 真正用到的那几个 API，但保留了几条**真实语义** ——
 * 少了它们就测不出问题：
 * - `ipcMain.handle` 重复注册同一通道会抛错（`install()` 的重入保护靠它）；
 * - `webContents.id` 全局唯一，窗口销毁后 `isDestroyed()` 为真；
 * - `desktopCapturer.getSources` 按 `thumbnailSize` 反查显示器，并可按显示器**卡住**（闸门），
 *   用来构造「其余屏还没抓完」的时序。
 */
import type { Rect } from '../../src/shared/types';

// ---------------------------------------------------------------- 状态

export interface FakeDisplay {
  id: number;
  bounds: Rect;
  scaleFactor: number;
  workArea: Rect;
}

export interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

export function defer(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** 两块尺寸不同的屏：`groupByWant` 会分成两次 getSources，闸门才能按屏区分。 */
export const DEFAULT_DISPLAYS: FakeDisplay[] = [
  {
    id: 1,
    bounds: { x: 0, y: 0, width: 200, height: 100 },
    scaleFactor: 1,
    workArea: { x: 0, y: 0, width: 200, height: 100 },
  },
  {
    id: 2,
    bounds: { x: 200, y: 0, width: 300, height: 100 },
    scaleFactor: 1,
    workArea: { x: 200, y: 0, width: 300, height: 100 },
  },
];

interface OpenWindow {
  owner: { processId: number; name: string };
  bounds: Rect;
}

export const state = {
  displays: DEFAULT_DISPLAYS as FakeDisplay[],
  cursor: { x: 10, y: 10 },
  /** 全部创建过的窗口（含已销毁）；包内建的窗口叫 `auto*`，测试建的叫 `host*` */
  windows: [] as FakeWindow[],
  /** `${窗口名}:${动作}`，按发生顺序 —— 用来断言时序 */
  events: [] as string[],
  /** 每次 getSources 请求的 displayId，按调用顺序 */
  captureCalls: [] as number[],
  /** displayId -> 待消耗的闸门（按顺序） */
  gates: new Map<number, Deferred[]>(),
  clipboardTexts: [] as string[],
  clipboardImages: 0,
  openWindowsResult: [] as OpenWindow[],
  screenPermission: 'granted',
  screenListeners: new Map<string, Set<(...args: unknown[]) => void>>(),
  saveDialog: { canceled: true, filePath: undefined } as { canceled: boolean; filePath?: string },
};

let nextContentsId = 0;

export function resetState(displays: FakeDisplay[] = DEFAULT_DISPLAYS): void {
  state.displays = displays;
  state.cursor = { x: 10, y: 10 };
  state.windows = [];
  state.events = [];
  state.captureCalls = [];
  state.gates = new Map();
  state.clipboardTexts = [];
  state.clipboardImages = 0;
  state.openWindowsResult = [];
  state.screenPermission = 'granted';
  state.screenListeners = new Map();
  state.saveDialog = { canceled: true, filePath: undefined };
  nextContentsId = 0;
}

/** 给某块屏的下一次抓屏加一道闸门：getSources 会等 `resolve()` 才返回。 */
export function gateDisplay(displayId: number): Deferred {
  const d = defer();
  const list = state.gates.get(displayId) ?? [];
  list.push(d);
  state.gates.set(displayId, list);
  return d;
}

export function screenListenerCount(event: string): number {
  return state.screenListeners.get(event)?.size ?? 0;
}

// ---------------------------------------------------------------- 窗口

export class FakeWebContents {
  readonly id: number;
  readonly sent: { channel: string; payload: unknown }[] = [];
  readonly loadedFiles: string[] = [];
  destroyed = false;
  private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();

  constructor() {
    this.id = ++nextContentsId;
  }

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload });
  }

  on(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
    return this;
  }

  once(event: string, cb: (...args: unknown[]) => void): this {
    return this.on(event, cb);
  }

  loadFile(file: string): Promise<void> {
    this.loadedFiles.push(file);
    return Promise.resolve();
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
}

export interface FakeWindowOptions {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  show?: boolean;
  __name?: string;
}

export class FakeWindow {
  readonly webContents = new FakeWebContents();
  readonly name: string;
  bounds: Rect;
  visible: boolean;
  destroyed = false;
  opacity = 1;
  ignoreMouseEvents = false;
  alwaysOnTop: { flag: boolean; level?: string } | null = null;
  hideCount = 0;
  showInactiveCount = 0;
  private readonly listeners = new Map<string, ((...args: unknown[]) => void)[]>();

  constructor(opts: FakeWindowOptions = {}) {
    this.name = opts.__name ?? `auto${state.windows.length + 1}`;
    this.bounds = { x: opts.x ?? 0, y: opts.y ?? 0, width: opts.width ?? 100, height: opts.height ?? 100 };
    this.visible = opts.show ?? false;
    state.windows.push(this);
    state.events.push(`${this.name}:create`);
  }

  setBounds(b: Rect): void {
    this.bounds = { ...b };
  }
  getBounds(): Rect {
    return { ...this.bounds };
  }
  setAlwaysOnTop(flag: boolean, level?: string): void {
    this.alwaysOnTop = { flag, level };
  }
  isAlwaysOnTop(): boolean {
    return this.alwaysOnTop?.flag ?? false;
  }
  setContentProtection(): void {}
  setIgnoreMouseEvents(ignore: boolean): void {
    this.ignoreMouseEvents = ignore;
  }
  setOpacity(value: number): void {
    this.opacity = value;
  }
  getOpacity(): number {
    return this.opacity;
  }
  hide(): void {
    this.visible = false;
    this.hideCount++;
    state.events.push(`${this.name}:hide`);
  }
  show(): void {
    this.visible = true;
    state.events.push(`${this.name}:show`);
  }
  showInactive(): void {
    this.visible = true;
    this.showInactiveCount++;
    state.events.push(`${this.name}:showInactive`);
  }
  focus(): void {
    state.events.push(`${this.name}:focus`);
  }
  moveTop(): void {}
  isVisible(): boolean {
    return this.visible;
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  close(): void {
    this.destroy();
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.webContents.destroyed = true;
    state.events.push(`${this.name}:destroy`);
    for (const cb of this.listeners.get('closed') ?? []) cb();
  }
  on(event: string, cb: (...args: unknown[]) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
    return this;
  }
  once(event: string, cb: (...args: unknown[]) => void): this {
    return this.on(event, cb);
  }
  loadFile(file: string): Promise<void> {
    return this.webContents.loadFile(file);
  }
}

/** `new BrowserWindow()` 的替身：多两个静态方法（`getAllWindows` / `fromWebContents`）。 */
export class BrowserWindow extends FakeWindow {
  static getAllWindows(): FakeWindow[] {
    return state.windows.filter((w) => !w.destroyed);
  }
  static fromWebContents(contents: unknown): FakeWindow | null {
    return state.windows.find((w) => w.webContents === contents) ?? null;
  }
}

/** 宿主的窗口（默认可见，好让 `hideOwnWindows` 真的藏它）。 */
export function createHostWindow(name: string, opts: FakeWindowOptions = {}): FakeWindow {
  return new BrowserWindow({ show: true, ...opts, __name: name });
}

// ---------------------------------------------------------------- electron 其余模块

export const screen = {
  getAllDisplays: (): FakeDisplay[] => state.displays,
  getPrimaryDisplay: (): FakeDisplay => state.displays[0],
  getCursorScreenPoint: (): { x: number; y: number } => ({ ...state.cursor }),
  screenToDipPoint: (p: { x: number; y: number }): { x: number; y: number } => ({ ...p }),
  on(event: string, cb: (...args: unknown[]) => void): void {
    const set = state.screenListeners.get(event) ?? new Set<(...args: unknown[]) => void>();
    set.add(cb);
    state.screenListeners.set(event, set);
  },
  off(event: string, cb: (...args: unknown[]) => void): void {
    state.screenListeners.get(event)?.delete(cb);
  },
};

interface FakeSource {
  display_id: string;
  id: string;
  name: string;
  thumbnail: { getSize(): { width: number; height: number }; toBitmap(): Buffer };
}

export const desktopCapturer = {
  async getSources(opts: { thumbnailSize: { width: number; height: number } }): Promise<FakeSource[]> {
    const { width, height } = opts.thumbnailSize;
    const display = state.displays.find(
      (d) =>
        Math.max(1, Math.round(d.bounds.width * d.scaleFactor)) === width &&
        Math.max(1, Math.round(d.bounds.height * d.scaleFactor)) === height,
    );
    if (!display) throw new Error(`fake desktopCapturer：没有尺寸为 ${width}x${height} 的显示器`);
    state.captureCalls.push(display.id);
    const gate = state.gates.get(display.id)?.shift();
    if (gate) await gate.promise;
    return [
      {
        display_id: String(display.id),
        id: `screen:${display.id}`,
        name: `screen ${display.id}`,
        thumbnail: {
          getSize: () => ({ width, height }),
          toBitmap: () => Buffer.alloc(width * height * 4, 255),
        },
      },
    ];
  },
};

export const nativeImage = {
  createFromBuffer: (buf: Buffer) => ({
    isEmpty: (): boolean => buf.byteLength === 0,
    getSize: (): { width: number; height: number } => ({ width: 40, height: 30 }),
    toJPEG: (): Buffer => Buffer.from([0xff, 0xd8]),
  }),
};

export const clipboard = {
  write: (): void => {
    state.clipboardImages++;
  },
  writeText: (text: string): void => {
    state.clipboardTexts.push(text);
  },
};

export class ClipboardItem {
  constructor(readonly items: Record<string, unknown>) {}
}

export const dialog = {
  showSaveDialog: async (): Promise<{ canceled: boolean; filePath?: string }> => ({ ...state.saveDialog }),
  showMessageBox: async (): Promise<{ response: number }> => ({ response: 1 }),
};

export const app = {
  getPath: (name: string): string => `/tmp/fake-${name}`,
  relaunch: (): void => {},
  exit: (): void => {},
};

export const shell = {
  openExternal: async (): Promise<void> => {},
};

export const systemPreferences = {
  getMediaAccessStatus: (): string => state.screenPermission,
};

export const openWindows = async (): Promise<OpenWindow[]> => state.openWindowsResult;

export const electronMock = {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  desktopCapturer,
  dialog,
  nativeImage,
  screen,
  shell,
  systemPreferences,
};

// ---------------------------------------------------------------- ipcMain

type Handler = (event: { sender: FakeWebContents }, ...args: never[]) => unknown;

export interface FakeIpcMain {
  /** 与真实 Electron 一致：同一通道注册第二个 handler 会抛错 */
  handle(channel: string, fn: Handler): void;
  removeHandler(channel: string): void;
  /** 测试用：直接以某个窗口的身份调 handler */
  invoke(channel: string, sender: FakeWebContents, ...args: unknown[]): unknown;
  size(): number;
  channels(): string[];
}

export function createFakeIpcMain(): FakeIpcMain {
  const handlers = new Map<string, Handler>();
  return {
    handle(channel, fn) {
      if (handlers.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`);
      }
      handlers.set(channel, fn);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
    invoke(channel, sender, ...args) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`fake ipcMain：通道 ${channel} 没有 handler`);
      return fn({ sender }, ...(args as never[]));
    },
    size() {
      return handlers.size;
    },
    channels() {
      return [...handlers.keys()];
    },
  };
}
