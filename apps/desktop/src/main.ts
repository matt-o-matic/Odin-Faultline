import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  shell,
  Tray,
} from "electron";
import {
  faultlinePlatformPaths,
  type FaultlinePlatformPaths,
} from "@faultline/platform-paths";
import { DesktopLocalManager } from "./manager-service.js";
import { createDesktopEnrollmentController } from "./enrollment-config.js";
import {
  DesktopEnrollmentStartSchema,
  DesktopLogComponentSchema,
  type DesktopLogComponent,
} from "./types.js";
import {
  LocalRemovalRequestSchema,
  LocalRepairRequestSchema,
} from "@faultline/local-manager";
import {
  elevatedEnrollmentAction,
  validateElevatedEnrollmentArguments,
} from "./elevated-enrollment.js";
import {
  parseMacosUserId,
  resolveMacosUserContext,
} from "./macos-user-context.js";
import {
  faultlinePathsForWindowsUser,
  parseWindowsUserSid,
} from "./windows-user-context.js";
import { createDesktopMaintenanceExecutor } from "./maintenance-config.js";
import type {
  PrivilegeNarration,
  PrivilegeNarrationEvent,
} from "./privilege-narration.js";

let mainWindow: BrowserWindow | undefined;
let tray: Tray | undefined;
let quitting = false;
let notificationTimer: NodeJS.Timeout | undefined;
const elevatedAction = elevatedEnrollmentAction(process.argv);
const manager = new DesktopLocalManager(
  app.getVersion(),
  undefined,
  undefined,
  createDesktopEnrollmentController(process.resourcesPath, {
    enableWindowsElevation: !elevatedAction,
    enableMacosElevation: !elevatedAction,
    privilegeNarrator: publishPrivilegeNarration,
  }),
  createDesktopMaintenanceExecutor(
    process.resourcesPath,
    undefined,
    publishPrivilegeNarration,
  ),
);
const compiledDirectory = dirname(fileURLToPath(import.meta.url));

function createWindow(): BrowserWindow {
  const existing = BrowserWindow.getAllWindows()[0];
  if (existing) return existing;
  const window = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 360,
    minHeight: 560,
    backgroundColor: "#101214",
    autoHideMenuBar: true,
    show: false,
    title: "Faultline",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: join(compiledDirectory, "preload.cjs"),
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.session.setPermissionRequestHandler(
    (_webContents, _permission, callback) => callback(false),
  );
  window.once("ready-to-show", () => window.show());
  window.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = undefined;
  });
  void window.loadFile(join(compiledDirectory, "index.html"));
  mainWindow = window;
  return window;
}

function showWindow(): void {
  const window = mainWindow ?? createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function createTray(): void {
  if (tray) return;
  const iconName = process.platform === "win32" ? "icon.ico" : "icon.png";
  const image = nativeImage.createFromPath(join(app.getAppPath(), iconName));
  tray = new Tray(image.resize({ width: 18, height: 18 }));
  tray.setToolTip("Faultline local manager");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open Faultline", click: showWindow },
    { label: "Open Hub", click: () => void openHub() },
    { type: "separator" },
    {
      label: "Quit local UI",
      click: () => {
        quitting = true;
        app.quit();
      },
    },
  ]));
  tray.on("click", showWindow);
}

function registerIpc(): void {
  ipcMain.handle("faultline:status", () => manager.status());
  ipcMain.handle(
    "faultline:logs",
    (_event, component: DesktopLogComponent | undefined) => {
      const parsed = DesktopLogComponentSchema.optional().safeParse(component);
      if (!parsed.success) throw new Error("Invalid log component.");
      return manager.logs(parsed.data);
    },
  );
  ipcMain.handle("faultline:doctor", () => manager.doctor());
  ipcMain.handle("faultline:notifications", () =>
    manager.notificationHistory());
  ipcMain.handle("faultline:support-bundle", async () => {
    const { path, ...artifact } = await manager.supportBundle();
    shell.showItemInFolder(path);
    return artifact;
  });
  ipcMain.handle("faultline:enrollment", () => manager.enrollment());
  ipcMain.handle("faultline:enrollment:start", (_event, input: unknown) =>
    withFailureNotification(
      "enrollment",
      () => manager.startEnrollment(DesktopEnrollmentStartSchema.parse(input)),
    ));
  ipcMain.handle("faultline:enrollment:resume", () =>
    withFailureNotification("enrollment", () => manager.resumeEnrollment()));
  ipcMain.handle("faultline:enrollment:cancel", () => manager.cancelEnrollment());
  ipcMain.handle("faultline:maintenance:repair", (_event, input: unknown) =>
    withFailureNotification(
      "repair",
      () => manager.repair(LocalRepairRequestSchema.parse(input)),
    ));
  ipcMain.handle("faultline:maintenance:update", () =>
    manager.reconcileUpdate());
  ipcMain.handle("faultline:maintenance:hardware-upgrade", () =>
    manager.hardwareUpgrade());
  ipcMain.handle("faultline:maintenance:hardware-status", () =>
    manager.hardwareUpgradeStatus());
  ipcMain.handle("faultline:maintenance:remove", (_event, input: unknown) =>
    manager.remove(LocalRemovalRequestSchema.parse(input)));
  ipcMain.handle("faultline:open-hub", openHub);
  ipcMain.on(
    "faultline:privilege-narration:rendered",
    (event, id: unknown, approved: unknown) => {
      if (typeof id !== "string" || event.sender !== mainWindow?.webContents) {
        return;
      }
      privilegeNarrationAcknowledgements.get(id)?.(approved === true);
    },
  );
}

const privilegeNarrationAcknowledgements = new Map<
  string,
  (approved: boolean) => void
>();

async function publishPrivilegeNarration(
  narration?: PrivilegeNarration,
): Promise<void> {
  const window = mainWindow;
  if (!window || window.isDestroyed()) return;
  const event: PrivilegeNarrationEvent = {
    id: randomUUID(),
    narration,
  };
  const approved = await new Promise<boolean>((resolve) => {
    let settled = false;
    const complete = (accepted: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      privilegeNarrationAcknowledgements.delete(event.id);
      resolve(accepted);
    };
    const timeout = setTimeout(
      () => complete(narration?.presentation !== "confirmation"),
      narration?.presentation === "confirmation" ? 10 * 60_000 : 750,
    );
    privilegeNarrationAcknowledgements.set(event.id, complete);
    window.webContents.send("faultline:privilege-narration", event);
  });
  if (narration?.presentation === "confirmation" && !approved) {
    throw new Error("Administrator authorization was cancelled before it started.");
  }
}

async function openHub(): Promise<void> {
  const origin = await manager.hubOrigin();
  const url = new URL(origin);
  if (url.protocol !== "https:"
    && !["localhost", "127.0.0.1"].includes(url.hostname)) {
    throw new Error("The configured Hub origin is not trusted.");
  }
  await shell.openExternal(url.toString());
}

async function refreshLocalNotifications(): Promise<void> {
  try {
    const { newEvents } = await manager.notificationCycle();
    showNativeNotifications(newEvents);
  } catch {
    // A failed diagnostic cycle must not interrupt the local manager.
  }
}

async function withFailureNotification<T>(
  operation: "enrollment" | "repair",
  action: () => Promise<T>,
): Promise<T> {
  try {
    return await action();
  } catch (error) {
    const event = await manager.recordOperationFailure(operation)
      .catch(() => undefined);
    if (event) showNativeNotifications([event]);
    throw error;
  }
}

function showNativeNotifications(
  events: readonly {
    severity: "warning" | "error";
    title: string;
    body: string;
  }[],
): void {
  if (!Notification.isSupported()) return;
  for (const event of events) {
    new Notification({
      title: event.title,
      body: event.body,
      ...(process.platform === "linux"
        ? { urgency: event.severity === "error" ? "critical" : "normal" }
        : {}),
    }).show();
  }
}

if (elevatedAction) {
  void app.whenReady().then(async () => {
    try {
      const macos = process.platform === "darwin";
      let paths: FaultlinePlatformPaths;
      if (process.platform === "win32") {
        validateElevatedEnrollmentArguments(
          process.argv,
          "--faultline-user-sid",
        );
        const sid = parseWindowsUserSid(process.argv);
        paths = await faultlinePathsForWindowsUser(sid);
      } else if (macos && process.geteuid?.() === 0) {
        validateElevatedEnrollmentArguments(
          process.argv,
          "--faultline-user-id",
        );
        const userId = parseMacosUserId(process.argv);
        const user = await resolveMacosUserContext(userId);
        paths = faultlinePlatformPaths({
          platform: "macos",
          home: user.home,
        });
        const controller = createDesktopEnrollmentController(
          process.resourcesPath,
          {
            enableWindowsElevation: false,
            enableMacosElevation: false,
            allowPayloadOverride: false,
            machineScopeOnly: true,
            paths,
            macosUserId: user.userId,
            macosUserName: user.userName,
          },
        );
        await controller.continueElevated(elevatedAction, true);
        app.exit(0);
        return;
      } else {
        throw new Error("The elevated enrollment platform context is invalid.");
      }
      const controller = createDesktopEnrollmentController(
        process.resourcesPath,
        {
          enableWindowsElevation: false,
          enableMacosElevation: false,
          allowPayloadOverride: false,
          paths,
        },
      );
      await controller.continueElevated(elevatedAction, macos);
      app.exit(0);
    } catch {
      app.exit(1);
    }
  });
} else {
  const primaryInstance = app.requestSingleInstanceLock();
  if (!primaryInstance) {
    app.quit();
  } else {
    app.on("second-instance", showWindow);
    app.on("before-quit", () => {
      quitting = true;
      if (notificationTimer) clearInterval(notificationTimer);
    });
    void app.whenReady().then(() => {
      registerIpc();
      createTray();
      showWindow();
      void refreshLocalNotifications();
      notificationTimer = setInterval(
        () => void refreshLocalNotifications(),
        60_000,
      );
      if (app.isPackaged && (process.platform === "win32" || process.platform === "darwin")) {
        app.setLoginItemSettings({ openAtLogin: true });
      }
      app.on("activate", showWindow);
    });
  }
}

app.on("window-all-closed", () => {
  // The tray/menu-bar manager remains available; endpoint services are separate.
});
