export const deviceTabs = ["overview", "developer", "intake", "runs"] as const;
export type DeviceTab = (typeof deviceTabs)[number];

export function deviceDetailPath(
  deviceId: string,
  tab: DeviceTab = "overview",
): string {
  const base = `/devices/${encodeURIComponent(deviceId)}`;
  return tab === "overview" ? base : `${base}?tab=${tab}`;
}

export function deviceConfigurationPath(
  deviceId: string,
  role: "developer" | "intake",
): string {
  return `${deviceDetailPath(deviceId)}/${role}/configuration`;
}

export function deviceTabFromSearch(params: URLSearchParams): DeviceTab {
  const value = params.get("tab");
  return deviceTabs.includes(value as DeviceTab)
    ? value as DeviceTab
    : "overview";
}
