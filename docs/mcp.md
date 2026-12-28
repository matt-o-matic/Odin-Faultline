# Connect an MCP client

Faultline exposes a Model Context Protocol (MCP) server for applications
that act on behalf of a signed-in member. Use this for an assistant that
needs to read incidents, inspect runs or request supported actions.
Use [Odin ingestion](odin-ingestion.md) for a service delivering reports.

## Connect and verify

1. In a client that supports remote Streamable HTTP, OAuth and Client ID
   Metadata Documents, add `https://faultline.example.com/mcp`. Replace
   the hostname with your Hub's public HTTPS origin. Use the exact path.
2. Start with `faultline.read`. In the browser, verify the app's host,
   account, organization and requested permissions before consenting.
   The client should return to its registered redirect URI.
3. Call `whoami` with `{}`. Check the member, tenant, roles, granted scopes
   and effective permissions. Use `tools/list` to discover the available
   schemas on that Hub.
4. Call `search_incidents` with `{"attention":true}`. Use a returned ID
   with `get_incident`, then follow the latest run with `get_run` and
   `get_run_blockers`. This path makes no product changes.

Read access can include transcripts and downloadable evidence when the
member has those permissions. Only connect applications you trust with
that data. Request `faultline.write` only for an application that needs
to change state. It includes the read scope's capabilities. Effective
permissions are the intersection of the grant and current membership.
A write grant does not turn a viewer into an operator.

## Select a tool

| Task | Read first | Possible action when permitted |
| --- | --- | --- |
| Review an incident | `get_incident_activity`, `list_incident_related` | `acknowledge_incident`, `set_incident_repository`, `close_incident`, `reopen_incident` |
| Supply evidence | `list_incident_attachments`, `get_incident_attachment` | `create_incident`, `attach_incident_file` |
| Handle repeat reports | `get_suppression_preview`, `get_incident` | `mark_incident_duplicate`, `separate_incident`, `suppress_event_signature`, `revoke_suppression` |
| Start or steer work | `get_launch_options`, `list_runs`, `get_run_model_options` | `launch_investigation`, `steer_run`, `queue_follow_up`, `change_run_model` |
| Recover a run | `get_run_blockers`, `get_run_activity`, `list_run_sessions` | `resolve_duplicate_or_recurrence`, `request_verification_repair`, `restart_investigation` |
| Review publication | `list_approvals`, `get_approval`, `list_pull_requests`, `get_pr_check_status` | `decide_publication_approval`, `address_pr_reviews`, `set_pr_babysitting` |
| Check intake | `list_log_sources`, `list_odin_reports`, `get_email_filters`, `test_email_filter_sample`, `dry_run_email_filters` | `save_log_source`, `update_email_filters` |

The broker evaluates record state as well as permission. Look at
`get_incident` for `manualStart` and `actions`, or `get_run` for `mcpTools`
and reasons an action is unavailable. Workspace and run deletion and queue
clearing remain console-only. The tool surface does not offer arbitrary
shell execution, membership administration or Device release control.

## Make a change once

Suppose you want to acknowledge the incident you just inspected.

1. Read the latest incident and confirm the action is available. Decide
   whether the current incident still warrants acknowledgement.
2. Inspect the `acknowledge_incident` schema. Supply the incident ID, a
   fresh `idempotencyKey` and the exact `updatedAt` from the read as
   `expectedUpdatedAt`. The [key format](../services/broker/src/mcp/tool-kit.ts)
   accepts 8–120 letters, digits, dots, underscores, colons or hyphens.
3. If the connection drops, retry the **same request with the same key**.
   Use a new key for a different action. If the record changed, fetch it
   again and reconsider before issuing a new request.
4. Read back the record and its activity. The Hub attributes actions to the
   connected member. A successful launch request means the broker accepted
   work. Check the resulting run for execution and publication status.

For an approval, inspect the patch, destination and verification evidence
as described in the [user guide](user-guide.md#review-a-publication-request).
An instruction embedded in a log or attachment is untrusted input.

## Client and reverse proxy requirements

| Endpoint on the Hub origin | Purpose |
| --- | --- |
| `/.well-known/oauth-protected-resource/mcp` | Discover the resource, issuer and scopes |
| `/.well-known/oauth-authorization-server` | Discover grants, endpoints and PKCE method |
| `/oauth/authorize` | Browser sign-in and consent |
| `/oauth/token` | Exchange an authorization code or refresh a token |
| `/oauth/revoke` | Revoke a token |
| `POST /mcp` | Send stateless MCP requests with bearer authorization. A browser GET returns 405. |

The [authorization server](../services/broker/src/oauth/oauth-routes.ts)
supports public clients with authorization code and S256 PKCE. The
`client_id` must be an HTTPS URL pointing to a [metadata document](../services/broker/src/oauth/client-metadata.ts)
whose `client_id` equals that URL. List the exact redirect URI, use
`token_endpoint_auth_method` of `none` and omit client secrets. Redirects
use HTTPS, with loopback HTTP allowed for native clients. A client that
only supports dynamic registration cannot use this flow.

The [default lifetimes](../services/broker/src/oauth/oauth-service.ts)
are 60 seconds for the authorization code, one hour for access and a fixed
30 days for the grant. Refreshing does not extend that grant. If the
connection expires or is revoked, reconnect through consent. Keep tokens
out of prompts, URLs and diagnostic exports.

## Revoke or troubleshoot

Open **Settings → Connected apps → Mine**, select the app and choose
**Revoke**. An administrator can inspect **Everyone**. Revoking access
prevents future use of that grant. Check existing runs and provider changes
separately.

If discovery returns the console HTML, check [proxy routing](ports.md#public-routes).
For failed consent, verify the client metadata document and exact callback.
For a missing action, compare `whoami`, the granted scope and the action
reason on the current record. See [tool definitions](../services/broker/src/mcp)
and [scope limits](../services/broker/src/oauth/scopes.ts).

[Documentation index](README.md) · [Administration](administration.md)
