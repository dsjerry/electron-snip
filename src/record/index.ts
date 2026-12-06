// 录制（子路径 electron-snip/record）：单屏录制，输出 GIF / MP4 / PNG 序列。
// 控制条页面随包发布在 renderer/record.html；动作与帧全部经 preload 的 window.snip.record 通信。
// 注意：本子路径是主进程模块 —— MP4 编码（buildMp4）依赖 WebCodecs，走浏览器可用的
// electron-snip/record/mp4，宿主渲染端复用它给自绘控制条编码。
import type { IpcMain } from 'electron';
import { CH } from '../shared/channels';
import type { RecordActionPayload, RecordDonePayload } from '../shared/types';
import { bootRecording, finishRecording, handleRecordAction } from './window';

export { cancelRecording, isRecording, startRecording } from './window';
export type { RecordConfig, RecordFinish, RecordHooks, RecordOptions } from './window';
export { buildGif, type StoredFrame } from './pipeline';

/** 注册录制的四条 IPC 通道，返回卸载函数。 */
export function installRecord(ipcMain: IpcMain): () => void {
  // 重入保护：重复 install 会让 ipcMain.handle 抛 “second handler”，先摘掉旧注册
  for (const ch of [CH.recordBoot, CH.recordAction, CH.recordDone]) ipcMain.removeHandler(ch);
  ipcMain.handle(CH.recordBoot, (e) => bootRecording(e.sender));
  ipcMain.handle(CH.recordAction, (e, payload: RecordActionPayload) => handleRecordAction(e.sender, payload));
  ipcMain.handle(CH.recordDone, (e, payload: RecordDonePayload) => finishRecording(e.sender, payload));
  return () => {
    ipcMain.removeHandler(CH.recordBoot);
    ipcMain.removeHandler(CH.recordAction);
    ipcMain.removeHandler(CH.recordDone);
  };
}
