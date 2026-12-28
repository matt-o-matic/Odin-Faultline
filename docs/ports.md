# Port registry

| Port | Component | Use |
|---:|---|---|
| `9680` | Hosted portal | Production static host, Vite development server, and Electron renderer URL |
| `9681` | Cloud/local broker | Tenant API, OIDC/session endpoints, durable command queue, enrollment, and event-driven WebSocket agent transport |
| `9682` | Monitor agent | Loopback-only health and development diagnostics; deployed agents connect outbound to `9681` |
| `9683` | Developer station | Loopback-only health and development diagnostics; deployed stations connect outbound to `9681` |
| `9684` | Reserved agent auxiliary | Available for a future loopback bridge; Codex currently uses managed child-process/app-server transport and does not bind it |
| `9685` | Reserved infrastructure test port | Used only by local integration fixtures when explicitly selected; no product runtime depends on it |
| `9686` | Reserved ingress/smoke port | Available for deployment smoke tests or a future telemetry ingress; no product runtime depends on it |

Mobile clients connect to the hosted portal/broker over HTTPS and do not require a separate relay port. Production deployments normally place TLS termination in front of `9680` and `9681`; agent diagnostic endpoints remain loopback-only.

The first live hosted deployment exposes only
`https://faultline.example.com:443`. Apache routes `/` to loopback `9680` and
`/api/*` plus `/releases/*` to loopback `9681`. Port `80` is reserved only for
Certbot HTTP-01 and HTTPS redirect. Neither `9680` nor `9681` is publicly bound
on that host.
