# ADR 0010: Engine provider-write containment

- **Status:** Accepted
- **Date:** 2026-07-22
- **Resolves:** Fabric question 18

## Context

The execution engine works autonomously inside a repository worktree, while Faultline must keep provider writes under its own policy, approval, and audit controls.

## Decision

Station prompts are minimal and task-focused; they do not enumerate prohibited provider operations. Prompt text is not a security boundary.

Where practical, the engine process receives no provider push or publication credentials. After every engine run, the station mechanically compares the remote working branch with the commits it recorded as station pushes and uses provider reference-status queries to find any issue or pull/merge request not recorded as a station write. The audit is attached to the run result, and any unexplained write fails the run.

Before the station commits or pushes, it records a worktree manifest containing modified, added, deleted, and untracked files plus the diff summary. Everything included in a Faultline-created pull/merge request is attributed to that investigation run; Faultline does not infer finer-grained human-versus-engine authorship within the request.

## Consequences

- Provider writes remain station-adapter operations.
- Credential isolation makes an attempted direct write a no-op where the platform permits it.
- Post-run evidence, rather than prompting alone, detects violations and blocks publication.
