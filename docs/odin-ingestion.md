# Odin bug-report ingestion

The hub maps an Odin tenant/project pair to an existing FaultLine repository. Tenant administrators manage mappings under **Settings → Odin ingestion** or **Sources**. Each source has one service key, shown at creation or rotation. The database stores only its hash. The general mutation receipt also omits the plain key; a lost creation response requires replacing the key from the source editor.

Bug Reporter verifies and stores the connection on its server. Internal project members can send a report from the dashboard. External testers cannot use the forwarding or connection endpoints.

## API

- `GET /api/ingestion/odin/:organizationId/:sourceId`: verify the bearer key and return its project/repository mapping.
- `GET /api/ingestion/odin/:organizationId/:sourceId/reports/:reportId/resolution`: read merge evidence with the same bearer key. Only receipts belonging to that source and organization are visible. Missing reports return 404; invalid, rotated, or disabled keys return 401. Responses use `Cache-Control: no-store`.
- `POST /api/ingestion/odin/:organizationId/:sourceId/reports`: submit a report using that key. The JSON body includes `odinTenantId`, `odinProjectId`, `reportId`, `description`, `reportUrl`, `capturedAt`, `priority`, and `evidence`.
- `POST /api/ingestion/odin/:organizationId/:sourceId/reports/:reportId/reopenings`: add evidence to a report that was reopened after it closed. See [Reopened reports](#reopened-reports).

Resolution responses contain `reportId`, the original receipt's `incidentId`, and `merged`. A closed incident or an unmerged closed PR is not merge evidence. The latest governing investigation must be complete, and every published change request must have a recorded `MERGED` provider status. Current combined-investigation membership is honored; a retired combined run cannot close the report. Duplicate incidents are not followed implicitly.

When merged, the response also contains `mergeId` (the first merged PR URL), `pullRequest: { url, title? }`, and optional `fixSummary` from the investigation's engine summary. The title is limited to 1,000 characters, the summary to 12,000, and the URL to 2,000. Faultline does not store PR bodies in provider references, so this endpoint does not return a body. Sparse evidence omits the unavailable fields. Bug Reporter can poll this endpoint and use the evidence to prepare a customer update; the endpoint does not send email or change either ticket.
- The response contains `incidentId` and `replayed`. New submissions return 201; retries return 200 with the same incident.

The endpoint verifies project identity and reporting origin. It rejects extra top-level fields, including caller-provided repository mappings or commands. Authentication happens before reading a request body; the body limit is 128 MiB. Existing broker rate limits apply.

Each new report creates its own incident, even when another report has the same description. Odin intake uses the tenant, project, and report ID as its identity and skips automatic content grouping. Users can combine incidents in Faultline. The existing ingestion transaction still enforces triage quotas. A durable receipt prevents the same report from adding another occurrence, even if its description changes or a reply is lost. Older receipts retain their original incident. This endpoint does not directly launch an investigation.

Screenshots, logs, annotations, and page metadata remain intact in an authenticated JSON evidence artifact. Internal comments are excluded by Bug Reporter. The incident’s Evidence tab links to the original report and each received bundle. FaultLine’s configured detailed-record retention applies to its evidence copies. Source mappings and replay receipts remain durable.

Files the reporter attached arrive in `evidence.attachments`: up to 20 entries of `{ filename, mediaType, size, sha256, data }`, where `data` is base64 and the combined `size` is under 25 MiB. The Hub rejects a malformed list. Bug Reporter checks file types (PDF, Word, and common raster images) before sending. The Evidence tab lists each attachment under its report and downloads it as a file. These routes read the retained bundle and verify both the bundle digest and each file's SHA-256:

- `GET /api/incidents/:id/odin-reports/:artifactId/attachments` (`incidents:view`) lists `index`, `filename`, `mediaType`, and `size`. The `artifactId` comes from the incident's report list; report IDs alone are unique only per source.
- `GET /api/incidents/:id/odin-reports/:artifactId/attachments/:index` (`artifacts:download`) returns the bytes as a sandboxed download.

A resent report takes the replay path, so attachments are stored once. Investigations send attachments to the coding model; see [Attachments in investigations](#attachments-in-investigations).

## Reopened reports

Bug Reporter calls the reopenings endpoint when a reporter or project member reopens a report already linked to an incident. The JSON body contains `reopeningId`, `reason` (1–10,000 characters, usually refined reproduction steps), `reopenedAt`, optional `reopenedBy`, and `evidence: { attachments? }`. Attachments follow the same rules as report attachments. Extra fields are rejected and the body limit is 40 MiB. The report must already have a receipt from the same source; otherwise the endpoint returns 404. New reopenings return 201 with `incidentId`, `reopeningId`, and `replayed`. Repeating a `reopeningId` returns 200 and stores nothing. An incident accepts at most 20 reopenings.

Each reopening is stored as its own evidence artifact under the same retention as the report bundle. The incident records the reason, time, author, and file count in `odinReopenings`. A closed incident reopens, its last-seen time moves to the reopening, and the timeline records **Bug Reporter report reopened**. The endpoint does not start or cancel an investigation; an operator restarts one when ready.

Investigations claimed after a reopening receive the new evidence first:

- The incident message sent to the Developer starts with the reopenings, newest first, followed by the original description, within the 20,000-character message limit. The stored incident message is unchanged.
- Images attached to reopenings (PNG, JPEG, GIF, or WebP up to 10 MiB) come before the original screenshots, newest reopening first, within the eight-image and 80 MiB worker bounds. The composed evidence keeps the original report's logs, annotations, metadata, and environment.
- Every file attached to a reopening, image or not, also reaches the coding model by name. See [Attachments in investigations](#attachments-in-investigations).

The Evidence tab lists each reopening under its report with the reason, a bundle download, and its attachments. The attachment routes accept a reopening's `artifactId`.

After a reopening, the resolution endpoint ignores investigations created before it. A merge from an earlier investigation therefore cannot close the reopened report again; only an investigation started after the newest reopening can.

Investigations also send the report screenshot to the coding model as an image.
`evidence.screenshot` contains the annotated image; `evidence.original` is used
only when that screenshot is absent. Either field accepts raw base64 or an
image data URL. Additional images may be supplied in `evidence.screenshots`,
an array with the same encoding. PNG, JPEG, GIF, and WebP are supported, with
at most eight images and 10 MiB per image. Duplicate image bytes are sent once.
Invalid, expired, or unavailable evidence stops the investigation instead of
silently dropping its screenshots. Image URLs and local file paths are rejected.

The Developer fetches evidence through a tenant-scoped endpoint restricted to
the job's current leased claimant, verifies the retained artifact digest, and
sends image inputs through T3's turn attachment protocol. Image bytes are not
written into the repository. The endpoint leaves out `evidence.attachments`,
so files do not count toward the Developer's 80 MiB evidence limit; they
arrive through the attachments route below. This requires the updated Developer; installing
only the Hub does not enable model image delivery.

## Attachments in investigations

The first turn of an investigation receives every file attached to the
incident, together with the screenshots. A follow-up turn on the same thread
does not resend them.

- `GET /api/agent/jobs/:jobId/attachments` returns the files for the
  Developer that holds the job's live lease, under the same authorization as
  `odin-evidence`. Another Developer, another organization, an expired lease,
  or a finished job receives 404 before storage is read. The response is JSON
  `{ jobId, attachments, omitted }`. Each attachment has `origin`
  (`odin-report`, `odin-reopening`, or `operator`), `incidentId`, `filename`,
  `mediaType`, `size`, `sha256`, and base64 `data`. The
  `x-faultline-evidence-sha256` header carries the digest of the body.
- The route reads the job's incident and its combined incidents. For each
  one, it sends the newest reopening's files first, then the original
  report's files, then operator uploads (`operator-attachment` artifacts).
  Identical files are sent once. Delivery stops at 20 files or 10 MiB in
  total, the limit installed Developers accept. A report can carry 25 MiB,
  so files past either limit are listed in `omitted` by name and size,
  without their bytes. Operators can still open them on the Evidence tab.
- The Hub checks every file against its recorded SHA-256 and returns 409 if
  they differ. The Developer checks the body digest, the job ID, each file's
  size, and each file's SHA-256, and stops the investigation on any mismatch.
  It never follows a URL or path found in a report.
- Images are recognized by their content, not their declared type. PNG, JPEG,
  GIF, and WebP files up to 5 MiB become image inputs, named by their original
  filename, after the page screenshot. A turn carries at most 16 images. A
  larger image is still saved and listed.
- Every attached file is saved beside the worktree in
  `.faultline-attachment-evidence/<job>/`, outside the repository, and removed
  when the run ends. The prompt contains a manifest with each file's original
  name, its source (reporter, reopening, or operator), type, size, SHA-256,
  and saved path. Small UTF-8 text files are also inlined, up to 24,000
  characters in total.
- The report's other evidence (logs, annotations, metadata, environment, and
  any other fields) is saved as `report-evidence.json` in the same directory.
  The prompt includes the first part of it, so that inlined text stays within
  48,000 characters.
- All of this is marked as untrusted evidence in the prompt. Filenames and
  text are JSON-quoted so they cannot close the evidence block.
- A Hub without the attachments route answers 404. The Developer then
  continues with screenshots only, and an Odin prompt says that the attached
  files were not provided.

This needs both the Hub and an updated Developer. Deploy the Hub first. Stations
receive the Developer change in a Device release.

## Deployment

The original ingestion rollout changed the Hub and console. Model image
delivery also changes the Developer and its shared engine contract, so follow
the applicable Device testing and release gates for that update.

PostgreSQL schema 22 adds `faultline_odin_sources` and `faultline_odin_receipts`, including the existing tenant isolation rules. Source changes remain hub-owned and are not added to agent desired state. Back up the database through the normal hub deployment process. An older broker rejects schema 22, so rollback across this boundary requires restoring the pre-deployment database backup as well as the application release.

Follow `Deploy.md` and `docs/deployments/hub.md`. Do not publish Device releases.

Reopened reports change only the Hub and console. The released Developer reads the prioritized evidence through its existing endpoint, so no Device release is needed. Reopenings live in the incident document and need no schema change. An older Hub does not know `odinReopenings` and drops it the next time it saves an incident; the reopening bundles remain as artifacts, but older releases neither list them nor prioritize them.

Report identity grouping changes no database schema, but older Hub releases
recompute content fingerprints at startup and can group separate reports that
this release already accepted. A rollback release must retain the Odin identity
guards to preserve those incidents. Restoring the pre-deployment database is
another option, but loses changes made since that backup; receipts alone do not
protect separate incidents from older startup grouping.
