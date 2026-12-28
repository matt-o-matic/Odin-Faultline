import type { MobileDeviceRegistration } from "@faultline/contracts";

export interface PushNotice {
  category: "incidents" | "runs" | "approvals" | "agentHealth";
  title: string;
  body: string;
  route: string;
  correlationId?: string;
}

export class PushNotifier {
  private readonly endpoint = process.env.FAULTLINE_EXPO_PUSH_ENDPOINT ?? "https://exp.host/--/api/v2/push/send";

  constructor(private readonly fetcher: typeof fetch = fetch) {}

  async send(devices: MobileDeviceRegistration[], notice: PushNotice): Promise<{ delivered: number; unavailable: number; invalidTokens: string[] }> {
    const targets = devices.filter((device) =>
      device.enabled
      && device.preferences[notice.category]
      && /^Expo(?:nent)?PushToken\[[^\]\s]+\]$/.test(device.pushToken));
    if (!targets.length) return { delivered: 0, unavailable: devices.length, invalidTokens: [] };
    let delivered = 0;
    const invalidTokens: string[] = [];
    for (let index = 0; index < targets.length; index += 100) {
      const batch = targets.slice(index, index + 100).map((device) => ({
        to: device.pushToken,
        title: notice.title,
        body: notice.body,
        sound: "default",
        data: { route: notice.route, correlationId: notice.correlationId },
      }));
      const response = await this.fetcher(this.endpoint, {
        method: "POST",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Push provider rejected a notification batch (${response.status}).`);
      const payload = await response.json() as { data?: Array<{ status?: string; details?: { error?: string } }> };
      const tickets = Array.isArray(payload.data) ? payload.data : [];
      for (const [ticketIndex, target] of targets.slice(index, index + 100).entries()) {
        const ticket = tickets[ticketIndex];
        if (ticket?.status === "ok") delivered += 1;
        else if (ticket?.details?.error === "DeviceNotRegistered") invalidTokens.push(target.pushToken);
      }
    }
    return { delivered, unavailable: devices.length - delivered, invalidTokens };
  }
}
