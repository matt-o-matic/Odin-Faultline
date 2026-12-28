export function isBrokerProxyPath(pathname: string): boolean {
  return pathname === "/api"
    || pathname.startsWith("/api/")
    || pathname === "/releases"
    || pathname.startsWith("/releases/");
}
