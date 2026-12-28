# Troubleshooting Faultline

Start with one example. Record its organization, timestamp with time zone,
service, environment, repository and the relevant Device, incident or run
ID. Check **Activity** before retrying. A lost response can hide a successful
provider write.

[Sign-in](#the-console-or-sign-in-fails) · [Pairing](#a-device-will-not-pair-or-connect) ·
[Missing reports](#no-incident-arrives) · [Queued work](#an-investigation-does-not-start) ·
[Interrupted work](#a-run-stopped-or-lost-its-station) · [Verification](#verification-is-missing-or-failed) ·
[Publication](#the-pr-or-incident-state-looks-wrong) · [Recovery](#recover-and-escalate)

## The console or sign-in fails

| Symptom | Check |
| --- | --- |
| Local console is unavailable | Verify the development processes started, then open <http://127.0.0.1:9681/health> and <http://127.0.0.1:9680>. Ensure installed services are not using [the same ports](ports.md). |
| Hosted UI loads but API calls fail | Check that the page, API and login callback use the intended public HTTPS origin. Verify the reverse proxy sends `/api/` to the broker. A working static page alone proves little about the broker. |
| Login succeeds but data or controls are missing | Check organization membership, [role](administration.md#access-and-data), filters and current record state. Confirm the issuer, audience and redirect configuration with the Hub operator. |
| Refresh shows new data but the page stays stale | Verify streaming on `/api/v1/stream`. Check proxy buffering, compression and timeouts. A Device socket and a browser event stream use different protocols. |
| Mobile sign-in fails | Use the public HTTPS origin without an API suffix. Check discovery at `/api/v1/mobile/auth/config`, the native redirect and identity client. |
| MCP returns 405 | A browser GET is expected to fail. Use a compatible client and [verify discovery and consent](mcp.md#client-and-reverse-proxy-requirements). |

## A Device will not pair or connect

1. **No download.** Confirm that a matching signed version has actually
   been published for that OS and architecture. The development desktop
   build cannot enroll a Device. See [populate the catalog](setup.md#4-populate-the-download-list).
2. **Setup rejected.** Check the target Hub, selected roles, clock, TLS
   trust, key-store availability and pairing-key lifetime. Use a distinct
   key per computer. If setup already started, inspect its progress before
   attempting another enrollment. Preserve the local identity files.
3. **Paired but offline.** Check the local manager and the expected service
   account. Developer runs in the owning user's context. Intake is a system
   service. Verify outbound HTTPS and the WebSocket upgrade on
   `/api/agent/socket`. A proxy forwarding ordinary requests may still
   block upgrades. Opening inbound Device ports will not help.
4. **Online but out of date.** Compare desired and observed revisions, last
   rejection, agent version and endpoint health. Correct invalid roots,
   credentials or commands and publish a new revision. For a failed
   upgrade, inspect the canary and local supervisor result before widening
   the [rollout](operations.md#whole-device-release-rollout-and-rollback).

## No incident arrives

First confirm the source is enabled and assigned to the intended target.
Remove restrictive **Incidents** filters and check existing occurrences,
duplicate links and suppressions. A retry with an already acknowledged
delivery ID will not increment the count.

| Origin | Next evidence to inspect |
| --- | --- |
| Local seed | Confirm the development stack is running from the same checkout. Look for `checkout-api` on the local Hub. The [seed](user-guide.md#try-the-console) bypasses a real file watcher. |
| Flat file or PM2 | Confirm the absolute path, PM2 home and service-account read access. Append a fresh, newline-terminated record **after** the watcher applies its revision. See the [paired test](administration.md#test-intake-without-starting-an-investigation). |
| Application Insights | Check credential reference, UTC query window and source health. Return `TimeGenerated` and `Message`. Incomplete query results or a failed checkpoint can block ingestion. |
| Email | Check mailbox polling, matching filters and **Intake review**. A conversation update or non-actionable message may have no new incident. Check scanner, format and retention before promoting missing attachments. |
| Azure DevOps | Verify the account, project monitor and filters match the work item. Inspect **Intake review** before changing state mappings or reprocessing. |
| Odin | Check the project, tenant and target source, then compare the report ID and receipt. Retrying the same report should reuse the existing mapping. Follow the [reopening procedure](odin-ingestion.md#reopened-reports) for a recurrence. |

If the Hub was unreachable, check Intake backlog and overflow before
assuming a source stopped. The buffer has finite capacity. Preserve its
state while diagnosing delivery.

## An investigation does not start

**No launch action.** Confirm permission, an open incident, repository
assignment and a supported origin. Normal telemetry uses `prod`,
`production`, `stage` or `staging`. For a linked duplicate open its primary.
For email review **Promote issue**. Follow an existing run if present.

**Queued.** Check **Devices → Developer** and **Repos** in this order.

1. Is an eligible station online with a free slot? Check capacity, queue
   priority and any requirement to use the station retaining the session.
2. Did it apply the latest repository policy? For `checkout-required`
   select an approved destination. Confirm the exact remote and branch.
3. Does the service owner have working Git, tracker and Codex logins?
   Verify the Jira site for a Jira-bound repository.
4. Is the selected provider and model available on that station? Check T3
   Connect, protocol 2, project settings and the provider's account state.
   A working T3 conversation does not prove native classification is ready.

**Waiting for a decision.** Open the run banner. A duplicate or recurrence
needs comparison with the existing tracker reference. **Approval needed**
requires an authorized decision on the current proposal. Adding another
station will not resolve either state.

## A run stopped or lost its station

Read the last activity, branch and provider links. If a lease expired
before work began, the broker can put the job back in the queue. With a
session or worktree already present, expect operator review. Reconnect
the original station and inspect its retained files before restarting.

- After a deliberate pause, review the current turn and choose **Resume
  automation** if offered.
- After **Stop now**, queued prompts will not restart the engine. Decide
  whether to keep the current changes, verify them or start another attempt.
- If the provider already has the branch or PR, reconcile that reference
  first. A station outage may have occurred after the write succeeded.

Do not delete a worktree to clear a blocked run. It may contain the only
copy of unpublished changes. See [run controls](user-guide.md#inspect-and-steer-a-run).

## Verification is missing or failed

Open **Changes → Files** and **Verification** together. Compare the actual
changed paths with the [focused and fallback rules](administration.md#choose-verification-commands).
A model-only result means you have no independent command evidence. A
matching focused command can also explain why the full suite did not run.

For a failed command check its arguments, working directory, dependency
setup and the service user's toolchain. Correct the underlying issue.
Use **Re-run verification** on the retained work when available. Review
policy changes and any invalidated approval. An audited **Accept and
continue** override is not evidence that a failing command passed.

## The PR or incident state looks wrong

| Observation | Interpretation and next step |
| --- | --- |
| Issue exists, PR does not | Live issue creation can precede investigation. Inspect the duplicate decision, patch, checks and PR approval separately. |
| Run has a patch but no provider write | Check **Publication → Mode**, the latest applied policy, pending approval and provider audit. Dry runs are expected to stop short of publishing. |
| Approval disappeared | Refresh the run. Patch or policy changes and lost execution leases can invalidate a proposal. Review the current change again. |
| PR opened manually is missing | Check the exact repository, branch and configured base. Retained-run discovery rejects ambiguous or fork matches. Its cadence slows after a day of inactivity and stops after 30 days. |
| PR has new changes but old checks | Follow-ups can update a branch without another full verification. Request a fresh check and compare the tested commit. |
| PR closed but incident remains open | Confirm whether it merged, whether other tracked requests remain open, and when the provider status last refreshed. A closed, unmerged PR needs an operator decision. |
| Evidence link is unavailable | Check download permission and [retention](operations.md#retention-operations). If a current object is missing, verify the artifact volume and backup pairing. |

## Recover and escalate

For a broker outage, start with [routine outage behavior](recovery-operations.md#routine-broker-outage)
and [observability](operations.md#broker-observability). For data loss or
migration failure, use [coordinated recovery](recovery-operations.md).
Keep workers disconnected until restored identity, state, queue and
evidence have been verified. A Hub rollback and a Device rollback have
separate procedures.

For a reproducible product issue include version, OS, role, source type,
time, expected result, actual result and a minimal synthetic example.
Use private operational records for correlation IDs and internal paths.
Keep customer data, live logs, transcripts, patches, pairing keys,
authorization headers, tokens and environment files out of public reports.

[Documentation index](README.md) · [Operations](operations.md)
