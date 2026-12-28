# Faultline domain language

Faultline connects incidents to agent investigations and the Devices that
collect telemetry or execute those investigations.

## Language

**Intake**:
The Device role that collects source telemetry and reports it to the broker.
Existing monitor names are compatibility aliases during migration.
_Avoid_: Monitor as the canonical Faultline role name

**Needs attention**:
An incident has one or more conditions that need operator action. This is a
tenant-visible queue, not a claim that work is assigned to the current viewer.
_Avoid_: Needs me for an unassigned tenant queue

**Run outcome**:
The recorded result of an investigation, such as a PR opened, issue created,
or dry-run completion. Publication alone does not prove deployment or recovery.
_Avoid_: Confirmed recovery based only on completed automation

**PR awaiting merge**:
A completed run with an unmerged pull request remains an active incident in
Needs attention. A PR closed without merging still needs follow-up. Faultline
automatically closes the incident only after its owning Developer reports that
every recorded change request was merged. This closure records merge completion,
not deployment or confirmed application recovery.

**Combined investigation**:
One investigation that covers distinct incidents from one or several sources
in one repository; the first incident selected is the primary, and its children
retain their evidence while sharing the investigation's state and outcome.
_Avoid_: Duplicate or merge for distinct tasks investigated together

**Follow-ups before merge**:
The total additional prompts submitted to an investigation after its initial
prompt and before its pull requests merge, including operator instructions and
automated repair or review prompts. Review rounds contribute to this total,
but clarification and other rework can contribute too.
_Avoid_: Review rounds as a synonym, or missing history reported as zero
