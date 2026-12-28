import { request } from "./api.js";

export interface ConnectedApp {
  grantId: string;
  clientId: string;
  clientName?: string;
  clientHost: string;
  userId: string;
  displayName: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  status: "active" | "revoked" | "expired";
  revokedAt?: string;
  revocationReason?: string;
}

export interface ConnectedAppsResponse {
  grants: ConnectedApp[];
  scope: "mine" | "all";
  canManageAll: boolean;
  currentUserId: string;
}

export function fetchConnectedApps(scope: "mine" | "all"): Promise<ConnectedAppsResponse> {
  return request<ConnectedAppsResponse>(`/api/connected-apps${scope === "all" ? "?scope=all" : ""}`);
}

export function revokeConnectedApp(grantId: string): Promise<{ revoked: boolean }> {
  return request<{ revoked: boolean }>(`/api/connected-apps/${encodeURIComponent(grantId)}/revoke`, { method: "POST" });
}
