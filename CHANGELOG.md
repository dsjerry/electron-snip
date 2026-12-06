# Changelog

## Unreleased

- 新增主进程会话状态机的回归测试（`tests/snipper-session.test.ts` + `tests/helpers/fake-electron.ts`）：假 electron + 抓屏闸门构造时序，覆盖启动期并发、收尾链跨会话、pick 等其余屏、`install()` 重入、IPC 发送方校验、`dispose()` 后不冒会话。7 条用例逐一把对应修复反向打回去验证过都能检出。
- 修复截图会话：其余屏抓屏的等待收敛到 `waitForRest()`（导出 / 钉图 / pick 移交共用），超时定时器返回前清掉，不再留悬挂 timer；`install()` 返回的卸载函数被后续 `install()` 顶替后变成空操作，不会连带摘掉后一次注册的同名 handler。

- 安全加固：遮罩 / 贴图 / 录制控制条 / 长图控制条与小地图窗口全部改为 `sandbox: true`（preload 只用 `contextBridge` / `ipcRenderer`，页面是 IIFE 产物不碰 Node）；冒烟脚本同步改成沙箱配置并验证通过。
- 安全加固：本包 IPC 只认**自己创建**的遮罩 / 贴图窗口（`rejectForeign`）。宿主把 `electron-snip/preload` 挂到自己的页面上时，`pin:boot`（整屏截图）、`pin:action`、`overlay:export`、`overlay:copyText` 等一律拒绝并记一条日志。
- 文档：README 平台注意补上安装脚本（npm 只读**宿主根项目**的 `allowScripts`，依赖包内的同名字段不生效）与打包（`get-windows` 的 `main` 可执行文件、`koffi` 的 `.node` 需要 `asarUnpack`，否则窗口吸附 / 自动滚动**静默降级**）。

- 修复截图会话：其余屏抓屏的收尾链不再跨会话 —— 旧链不再清掉新会话的 `pendingRest`（导出 / 钉图会漏等其余屏、拼接缺一块），也不再把新会话刚藏起来的宿主窗口放回来（会被截进新截图）。
- 修复截图会话：`start()` / `pick()` 启动期间（等权限 / 抓屏）重复触发一律忽略，不再并行抓屏互相覆盖 `hiddenWindows` / `session` / `pendingRest`；抓屏途中被 `cancel()` / `dispose()` 收场则放弃本次会话，不再在 `dispose()` 之后冒出孤儿遮罩窗口。
- 修复 pick 移交：`pick()` 确认时与其余屏抓屏赛跑（与导出 / 钉图同一规则），选区落在晚到的那块屏上不再静默失败；等待期间定住选区，重复的 Enter / 双击不会移交两次。
- 修复 `install()` 重入：重复安装先摘掉旧注册（同一通道二次 `handle` 会抛 “second handler”），返回的卸载函数幂等且只摘本次注册；`installRecord` / `installScroll` 同样先摘旧注册。
- 长图自动滚动支持 macOS：CGEvent 注入滚轮事件（与 Windows 的 SendInput 同一抽象，见 `scroll/injector.ts`），按视口比例步进；需要「辅助功能」权限，缺失时引导并回退手动模式。
- 长图拼接加固：探针改为按行方差挑选的高对比行并加第二段探针互证（重复内容的假匹配不再拼进长图）；自动检测吸底固定带并在对齐 / 追加时剔除；失配提示改为「向上滚回一点再继续」。
- 录制新增 MP4 输出：控制条渲染进程用 WebCodecs 编 H.264，配零依赖的手写 MP4 封装器（faststart）；编码器以 `buildMp4` 从浏览器可用的 `electron-snip/record/mp4` 导出，供宿主自绘控制条复用。
- 新增 `Snipper.pick(options)`：框选后不进工具条，确认选区直接移交宿主；配套 `release()` 结束移交。
- 新增子路径：`electron-snip/ocr`（系统 OCR）、`electron-snip/scroll`（长图）、`electron-snip/record`（录制 GIF / PNG 序列）、`electron-snip/utils`、`electron-snip/annotations`。
- 修复长图：自动滚动在注入器加载期间被取消时可能访问已清空的状态，并残留定时器阻断之后的自动滚动；注入器加载失败改为记录日志而非抛错。
- 修复录制：最长时长按录制时间（扣除暂停）计算，不再按墙上时钟提前截断；会话收场按会话身份判断，避免异步回调误杀下一次录制。
- 录制编码器只依赖 `Uint8Array`，可在渲染进程运行。
- 主进程模块统一使用可注入的日志器，不再直接写 `console`。
- 控制条落位逻辑（长图 / 录制）合并为 `placeBar`，并补充单元测试。
- 清理未使用的类型与函数；修正注释中指向宿主文件的陈旧引用。
- 冒烟脚本消除 `console-message` 弃用警告，新增 `npm run smoke:record`。

- macOS 屏幕录制权限：原生探测每个进程只做一次；引导过用户后，未授权时弹窗提供「我已授权，重启应用」。
- 文字标注支持自动换行：文字框宽度即换行宽度，绘制与导出与输入时的折行一致；回车与 Shift+回车换行。
- 箭头样式改为图标按钮（实心 / 空心），悬停显示中文名称。
- 标注绘制支持 Shift 约束：矩形变正方形、椭圆变正圆，画笔与荧光笔变直线（松开 Shift 恢复手绘）。

## 0.1.0

首个版本，从 screenshots-demo 抽离。

- 跨屏框选（混合 DPI、负坐标虚拟屏），松手后进入调整阶段。
- 窗口吸附（`get-windows`，异步枚举，不触发额外权限框）。
- 标注引擎：箭头、直线、矩形、椭圆、画笔、荧光笔、马赛克（选区 / 涂抹 / 模糊）、序号、文字；撤销 / 重做；滚轮调线宽。
- 钉住为贴图（阴影留白、透明窗口、可缩放 / 调透明度 / 穿透）；`pinImage` 支持独立图片。
- 复制 / 保存经 `onExport` 交给宿主；未提供时使用内置剪贴板与保存框。
- 宿主动作（`actions`）与通用结果面板（loading / ok / error）。
- 导出 `ensureScreenCaptureAccess`（macOS 屏幕录制权限引导）。

Electron 兼容范围：`>=43`。
