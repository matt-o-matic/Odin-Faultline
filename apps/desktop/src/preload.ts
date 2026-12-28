import { contextBridge, ipcRenderer } from "electron";
import type {
  DesktopLogComponent,
  DesktopManagerApi,
} from "./types.js";

const api: DesktopManagerApi = {
  platform: process.platform,
  versions: {
    chrome: process.versions.chrome,
    electron: process.versions.electron,
  },
  status: () => ipcRenderer.invoke("faultline:status"),
  logs: (component?: DesktopLogComponent) =>
    ipcRenderer.invoke("faultline:logs", component),
  doctor: () => ipcRenderer.invoke("faultline:doctor"),
  notifications: () => ipcRenderer.invoke("faultline:notifications"),
  createSupportBundle: () =>
    ipcRenderer.invoke("faultline:support-bundle"),
  enrollment: () => ipcRenderer.invoke("faultline:enrollment"),
  startEnrollment: (input) =>
    ipcRenderer.invoke("faultline:enrollment:start", input),
  resumeEnrollment: () => ipcRenderer.invoke("faultline:enrollment:resume"),
  cancelEnrollment: () => ipcRenderer.invoke("faultline:enrollment:cancel"),
  repair: (input) => ipcRenderer.invoke("faultline:maintenance:repair", input),
  reconcileUpdate: () =>
    ipcRenderer.invoke("faultline:maintenance:update"),
  remove: (input) => ipcRenderer.invoke("faultline:maintenance:remove", input),
  hardwareUpgrade: () => ipcRenderer.invoke("faultline:maintenance:hardware-upgrade"),
  hardwareUpgradeStatus: () => ipcRenderer.invoke("faultline:maintenance:hardware-status"),
  openHub: () => ipcRenderer.invoke("faultline:open-hub"),
  onPrivilegeNarration: (listener) => {
    const receive = (
      _event: Electron.IpcRendererEvent,
      value: Parameters<typeof listener>[0],
    ) => listener(value);
    ipcRenderer.on("faultline:privilege-narration", receive);
    return () => ipcRenderer.removeListener(
      "faultline:privilege-narration",
      receive,
    );
  },
  acknowledgePrivilegeNarration: (id, approved) =>
    ipcRenderer.send(
      "faultline:privilege-narration:rendered",
      id,
      approved,
    ),
};

contextBridge.exposeInMainWorld("faultlineDesktop", api);
