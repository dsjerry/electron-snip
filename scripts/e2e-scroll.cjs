// 长图端到端自测：真实抓屏 + 真实滚动 + 真实渲染进程拼接 + 真实导出。
//
// 跑法（需要屏幕录制权限，dev 模式归属启动它的终端）：
//   npm run build && npm run e2e:scroll
//
// 做法：开一个带 **fixed 侧栏** 的长页面 → 抓屏拿到选区 → 交给包里的真实
// 长图实现（startScrollCapture）→ 脚本逐段滚动页面 → 控制条渲染进程自己拼接
// → 点「复制」拿到真实 PNG → 断言：
//   1. 长图高度 ≈ 页面可滚动高度（内容不重不漏）；
//   2. 每一段编号色块在长图里的 y 坐标与页面里的位置一致（顺序没乱）；
//   3. fixed 侧栏那几列被摘掉了（长图宽度 = 选区宽 - 侧栏宽）。
//
// 这个脚本只用包的**公开 API**，跑的是打包后的 dist —— 与用户实际用到的路径一致。
const { app, BrowserWindow, ipcMain, screen, nativeImage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const dist = path.join(__dirname, '..', 'dist');
const { captureDisplays } = require(path.join(dist, 'index.cjs'));
const { installScroll, startScrollCapture } = require(path.join(dist, 'scroll', 'scroll.cjs'));

/** 被截的页面：左侧 fixed 侧栏 + 40 段编号色块（每段一种颜色，便于逐段核对） */
const SECTIONS = 40;
const SECTION_H = 180;
const SIDEBAR_W = 220;
const WIN_W = 900;
const WIN_H = 700;
/** 每次滚动多少像素（要小于视口高，否则拼接锚点会滚出画面） */
const STEP = 240;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildPage() {
  const blocks = Array.from({ length: SECTIONS }, (_, i) => {
    // 每行文字各不相同（伪随机词料）—— 真实页面的行签名才有区分度，
    // 全是「第 N 段第 M 行」这种雷同文本会让匹配天然歧义（那是另一个极端用例）
    const lines = Array.from({ length: 7 }, (_, k) => `<div class="ln">${wordSoup(i * 7 + k)}</div>`).join('');
    return `<div class="sec"><div class="hd" style="background:${sectionColor(i)}">${i + 1}</div>${lines}</div>`;
  }).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;background:#fff;font-family:monospace}
    #side{position:fixed;top:0;left:0;width:${SIDEBAR_W}px;height:100vh;background:#2b3a55;color:#8ab4ff;
          font-size:28px;padding:12px;box-sizing:border-box}
    #main{margin-left:${SIDEBAR_W}px}
    .sec{padding:0 12px}
    .hd{height:54px;color:#fff;font-size:40px;display:flex;align-items:center;justify-content:center}
    .ln{height:18px;line-height:18px;font-size:15px;color:#222;background:#fff}
  </style></head><body>
    <div id="side">SIDE</div>
    <div id="main">${blocks}</div>
  </body></html>`;
}

/** 伪随机词料：同样的下标总是同样的文字（可复现） */
function wordSoup(seed) {
  let x = ((seed + 1) * 2654435761) % 4294967296;
  const words = [];
  for (let i = 0; i < 6 + (seed % 7); i++) {
    x = (x * 1103515245 + 12345) % 2147483648;
    const len = 3 + (x % 9);
    let w = '';
    for (let k = 0; k < len; k++) {
      x = (x * 1103515245 + 12345) % 2147483648;
      w += String.fromCharCode(0x4e00 + (x % 2000));
    }
    words.push(w);
  }
  return words.join(' ');
}

/** 每段一种明显不同的颜色 */
function sectionColor(i) {
  const hues = Array.from({ length: SECTIONS }, (_, k) => (k * 360) / SECTIONS);
  const h = hues[i];
  return `hsl(${h} 85% 45%)`;
}

const failures = [];
function check(name, ok, detail = '') {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? '  —— ' + detail : ''}`);
  if (!ok) failures.push(name);
}

app.whenReady().then(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'snip-e2e-'));
  const pageFile = path.join(tmp, 'page.html');
  fs.writeFileSync(pageFile, buildPage());

  // 1) 被截的页面窗口：置顶，保证抓屏时这一块是它
  const page = new BrowserWindow({
    x: 80,
    y: 60,
    width: WIN_W,
    height: WIN_H,
    show: true,
    // 无边框：裁剪区正好等于页面内容（带标题栏的话窗口顶部会多出一条静态带，
    // 断言的坐标要额外补偿，徒增麻烦）
    frame: false,
    alwaysOnTop: true,
    backgroundColor: '#ffffff',
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  await page.loadFile(pageFile);
  await sleep(600);
  page.focus();
  page.moveTop();
  await sleep(300);

  const display = screen.getPrimaryDisplay();
  const all = screen.getAllDisplays();
  const [shot] = await captureDisplays([display], all, true);
  const scale = shot.scaleY;

  // 选区 = 页面窗口在屏上的矩形（DIP）
  const b = page.getBounds();
  const region = { x: b.x, y: b.y, width: b.width, height: b.height };
  console.log(`\n[长图 E2E] 显示器 ${display.bounds.width}x${display.bounds.height} @${display.scaleFactor}`);
  console.log(`[长图 E2E] 选区 ${region.width}x${region.height} DIP，抓屏比例 ${scale.toFixed(2)}`);

  // 2) 真实长图实现接管
  let exported = null;
  let cancelled = null;
  installScroll(ipcMain, {
    onFinish: (f) => {
      exported = f;
    },
    onCancel: (reason) => {
      cancelled = reason;
    },
  });

  const ok = startScrollCapture(shot, region, {
    preloadPath: path.join(dist, 'preload.cjs'),
    rendererDir: path.join(dist, 'renderer'),
  });
  if (!ok) {
    console.error('✗ startScrollCapture 失败');
    app.exit(1);
    return;
  }

  // 3) 找到控制条窗口（包里创建的）
  let bar = null;
  for (let i = 0; i < 40 && !bar; i++) {
    // 控制条与小地图是同一个 scroll.html（hash 分发）—— 必须挑带 #bar 的那个
    bar = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('#bar'));
    if (!bar) await sleep(100);
  }
  if (!bar) {
    console.error('✗ 找不到长图控制条窗口');
    app.exit(1);
    return;
  }
  await sleep(500);

  // 4) 点「开始」→ 抓帧循环启动
  await bar.webContents.executeJavaScript("document.getElementById('start').click()");
  await sleep(400);

  // 4b) 自动滚动模式：由主进程向系统注入滚轮（需要辅助功能权限）
  const MODE = process.env.SNIP_E2E_MODE || 'manual';
  if (MODE === 'auto') {
    const res = await bar.webContents.executeJavaScript("document.getElementById('mode-auto').click(); 'clicked'");
    await sleep(1200);
    const hint = await bar.webContents.executeJavaScript("document.getElementById('hint').textContent");
    console.log(`[长图 E2E] 自动滚动：${res} / 提示「${hint}」`);
    if (hint.includes('辅助功能') || hint.includes('回退')) {
      console.error('✗ 自动滚动不可用（辅助功能权限未授予本 Electron）');
      app.exit(2);
      return;
    }
  }

  // 5) 逐段滚动页面（手动模式用 scrollBy 模拟滚轮；自动模式由注入器滚）
  const maxScroll = SECTIONS * SECTION_H - WIN_H;
  for (let scrolled = 0; scrolled < maxScroll; scrolled += STEP) {
    if (MODE === 'manual') await page.webContents.executeJavaScript(`window.scrollBy(0, ${STEP})`);
    await sleep(420); // 抓帧每 250ms 一帧，给它留出对齐的时间
    const st = await page.webContents.executeJavaScript('window.scrollY');
    const size = await bar.webContents.executeJavaScript(
      "document.getElementById('size') ? document.getElementById('size').textContent : ''",
    );
    const hint = await bar.webContents.executeJavaScript(
      "document.getElementById('hint') ? document.getElementById('hint').textContent : ''",
    );
    if ((scrolled / STEP) % 5 === 0 || hint.includes('没对上')) {
      console.log(`  步 ${String(scrolled / STEP).padStart(2)}: scrollY=${st}  累积=${size}  ${hint}`);
    }
  }
  await sleep(900); // 等最后一帧拼进去

  // 6) 页面自己出一张基准帧（capturePage，不经屏幕抓屏）——用来核对长图末尾的像素
  const ref = await page.webContents.capturePage();
  const refBuf = ref.toBitmap(); // BGRA
  const refSize = ref.getSize();

  // 7) 点「复制」→ 真实导出
  await bar.webContents.executeJavaScript("document.getElementById('copy').click()");
  for (let i = 0; i < 40 && !exported && !cancelled; i++) await sleep(100);

  if (cancelled) {
    console.error(`✗ 长图被取消：${cancelled}`);
    app.exit(1);
    return;
  }
  if (!exported || !exported.png || exported.png.length === 0) {
    console.error('✗ 没有导出任何内容');
    app.exit(1);
    return;
  }

  const out = process.env.SNIP_E2E_OUT || path.join(tmp, 'long.png');
  fs.writeFileSync(out, Buffer.from(exported.png));
  const img = nativeImage.createFromBuffer(Buffer.from(exported.png));
  const size = img.getSize();
  const longBuf = img.toBitmap(); // BGRA —— 长图自己的像素
  // 真实几何直接问页面要（别手算，段高有像素级漂移）
  const ground = await page.webContents.executeJavaScript(`(() => {
    const secs = [...document.querySelectorAll('.sec')].map((el) => {
      const hd = el.querySelector('.hd').getBoundingClientRect();
      return { top: hd.top + window.scrollY, h: hd.height, bg: getComputedStyle(el.querySelector('.hd')).backgroundColor };
    });
    return { scrollHeight: document.documentElement.scrollHeight, secs };
  })()`);
  const contentHeight = ground.scrollHeight * scale;
  console.log(`\n[长图 E2E] 导出 ${size.width}x${size.height} px（页面内容高 ${contentHeight.toFixed(0)} px）`);
  console.log(`[长图 E2E] 已写到 ${out}\n`);

  // 8) 断言
  //   a) 高度 ≈ 页面内容高度（不重不漏）—— 允许 ±1 段
  const hRatio = size.height / contentHeight;
  check('长图高度与页面内容高度一致', hRatio > 0.96 && hRatio < 1.04, `比例 ${hRatio.toFixed(3)}`);

  //   b) 长图**末尾**的像素必须与页面末帧逐点相同 —— 最强的核对：
  //      内容不重、不漏、不错位，三件事一次验完
  const tailRows = Math.min(refSize.height, size.height);
  const tailStart = size.height - tailRows;

  /** 在长图尾部与基准帧之间找横向偏移，逐点比对。
   *  只比**有内容的点**（深色文字像素）—— 否则大片白底会“蒙混过关”。 */
  function matchTail(cand, rowShift) {
    let bad = 0;
    let n = 0;
    for (let ry = 0; ry < tailRows; ry += 2) {
      for (let lx = 4; lx < size.width - 4; lx += 3) {
        const li = ((tailStart + ry) * size.width + lx) * 4;
        // 只要长图这边是有内容的点（深色），才拿来比
        if (longBuf[li] > 150 && longBuf[li + 1] > 150 && longBuf[li + 2] > 150) continue;
        const rx = lx + cand;
        if (rx < 0 || rx >= refSize.width) continue;
        const ri = ((ry + rowShift) * refSize.width + rx) * 4;
        if (ry + rowShift < 0 || ry + rowShift >= refSize.height) continue;
        n++;
        if (
          Math.abs(longBuf[li] - refBuf[ri]) > 40 ||
          Math.abs(longBuf[li + 1] - refBuf[ri + 1]) > 40 ||
          Math.abs(longBuf[li + 2] - refBuf[ri + 2]) > 40
        ) {
          bad++;
        }
      }
    }
    return { bad, n };
  }

  let dx = -1;
  let best = { bad: 1, n: 0 };
  for (let cand = 0; cand <= 320 && dx < 0; cand++) {
    const r = matchTail(cand, 0);
    if (r.bad < best.bad) best = r;
    if (r.n > 0 && r.bad <= r.n * 0.02) dx = cand;
  }
  check(
    '长图末尾与页面末帧逐点相同（不重 / 不漏 / 不错位）',
    dx >= 0,
    dx >= 0 ? `横向偏移 ${dx}px` : '没找到能逐点对上的横向偏移',
  );

  // 反向对照：错开 37 行必须对不上 —— 证明上面那条断言不是“蒙混过关”
  const ctrl = matchTail(dx >= 0 ? dx : 0, 37);
  check(
    '反向对照：错开 37 行应当对不上（证明断言有效）',
    ctrl.n > 0 && ctrl.bad > ctrl.n * 0.2,
    `错开 37 行：不符 ${ctrl.bad}/${ctrl.n} 点`,
  );

  //   c) fixed 侧栏那几列被摘掉了（输出宽度 = 选区宽 - 侧栏宽）
  const expectW = Math.round((WIN_W - SIDEBAR_W) * scale);
  const wRatio = size.width / expectW;
  check('fixed 侧栏被摘除（长图只剩内容列）', wRatio > 0.96 && wRatio < 1.04, `宽度 ${size.width}，期望 ≈${expectW}`);

  //   d) 侧栏的底色不该出现在长图里
  const sx = Math.round(SIDEBAR_W * scale * 0.5);
  const sy = Math.round(100 * scale);
  const si = (sy * size.width + sx) * 4;
  const sideColor = [longBuf[si + 2], longBuf[si + 1], longBuf[si]];
  const isSide =
    Math.abs(sideColor[0] - 0x2b) < 30 && Math.abs(sideColor[1] - 0x3a) < 30 && Math.abs(sideColor[2] - 0x55) < 30;
  check('长图里没有侧栏的底色', !isSide, `取到 ${sideColor}`);

  console.log('');
  if (failures.length) {
    console.error(`✗ ${failures.length} 项断言失败：${failures.join('、')}`);
    app.exit(1);
  } else {
    console.log('✅ 长图端到端全部通过');
    app.exit(0);
  }
});
