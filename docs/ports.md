# Port registry

The shared [Hub](architecture.md#2-production-deployment-topology) and
enrolled Devices normally run on different machines. The same port can
have different uses on each host. Keep diagnostics on loopback.

| Port | Hub or development machine | Device |
| --- | --- | --- |
| 9680 | Portal host or Vite development server | The desktop manager opens the hosted UI in a browser |
| 9681 | Broker API, SSE, agent WebSocket, OAuth and MCP | Local development broker only |
| 9682 | Keycloak in the Ubuntu reference stack | Intake health and diagnostics |
| 9683 | Reserved for a local Developer role | Developer health and diagnostics |
| 9684–9686 | Reserved for auxiliary services and test fixtures | No inbound access required |

Local compatibility mode starts the portal, broker and both roles on
9680–9683. Do not start a second service on an occupied binding.
The [integration tests](../README.md#verification) need free fixture ports.

## Public routes

The [reference virtual host](../deploy/ubuntu/apache/faultline-ssl.conf)
terminates HTTPS on port 443. Port 80 handles HTTP-01 certificate validation
and redirection. PostgreSQL stays on the private container network.

| External path | Destination |
| --- | --- |
| `/` | Portal on loopback 9680 |
| `/identity/` | Keycloak on loopback 9682 |
| `/api/` and `/releases/` | Broker on loopback 9681 |
| `/api/agent/socket` | Broker with WebSocket upgrade |
| `/api/v1/stream` | Broker with streaming SSE responses |
| `/mcp`, `/oauth/` and OAuth discovery under `/.well-known/` | Broker for [connected apps](mcp.md) |

Devices initiate HTTPS and secure WebSocket connections to the public Hub
origin. Mobile clients use that same HTTPS origin. Neither needs direct
access to the Hub's internal ports. T3 is a separately managed service on
the Developer station. See [station configuration](setup.md#6-make-the-roles-ready-for-work).
