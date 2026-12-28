# ADR 0022: Capability- and plugin-aware engine routing

- **Status:** Accepted
- **Date:** 2026-07-24
- **Amended:** 2026-08-07
- **Resolves:** Low-cost triage, simple-fix routing, and multimodal escalation

## Context

Faultline can consume locally authenticated coding engines with materially
different model catalogs, plugins, modalities, quality tiers, latency, cost,
and usage pools. A single global model field either wastes expensive capacity
on lightweight work or sends work to a model that cannot use the inputs and
tools it needs. Provider-specific rankings also differ: a named model or plugin
that is high-tier for one engine has no portable meaning in another.

T3 exposes its live provider/model catalog and exact model option descriptors
through authenticated `server.getConfig`. Spark remains in the Codex catalog as
a legacy model, but automatic lightweight work now uses Luna at maximum
reasoning. Visual inspection and complex cross-cutting changes still require an
eligible higher-capability route.

## Decision

Add a provider-neutral routing interface inside the Developer station. Every
engine adapter reports its current account-visible model catalog with routing
metadata for:

- text and image input;
- browser, computer-use, and other engine tool/plugin availability;
- supported complexity/reasoning class;
- latency and cost class;
- usage-pool identity when the engine exposes one; and
- current availability for the active linked account.

The router chooses the least expensive eligible model with a high expected
chance of success. Eligibility is a hard gate; cost cannot compensate for a
missing modality, plugin, tool, or repository-policy requirement. Desired state
configures provider-neutral tiers and may override adapter-specific mappings
and reasoning effort. Adapter task/complexity preferences govern automatic
selection only: the Hub offers every available model on every route, and an
explicit tenant selection wins over those preferences. An unavailable model or
one missing a concretely required modality, plugin, tool, or selected reasoning
effort cannot be forced.

The T3 routing defaults are:

1. use `gpt-5.6-luna` at `max` reasoning for nano fatal/crash classification;
2. use Luna at `max` for mini first-occurrence triage and semantic duplicate classification;
3. use Luna at `max` for the initial attempt at a bounded text-only backend fix;
4. keep Spark manually selectable when T3 reports it, but never select it automatically;
5. use Terra only as the automatic read-only visual-validation classifier and
   never as an automatically selected coding model;
6. use Sol at `xhigh` reasoning for broad or complex fixes; and
7. fail closed without automatic substitution when a named route is unavailable.

These defaults do not prevent a tenant administrator from explicitly assigning
Luna or Terra to coding work, Sol to another route, or another reasoning effort.
That override is recorded and honored when the model supports the route's
concrete inputs and tools.

Other adapters own their own rankings. A future Claude Code adapter may, for
example, map Fable to a higher capability tier without teaching broker or
station core what Fable means.

A handoff retains the incident, isolated worktree, repository instructions,
current patch and dirty-file manifest, verification evidence, and run lineage.
The receiving route assesses the existing work rather than creating an
unrelated investigation. Each classification, coding attempt, escalation, and
visual-validation handoff records the adapter, opaque account reference, model,
required/advertised capabilities, routing reason, and usage-pool identity when
available. Credentials remain local.

Remaining-limit reporting stays display-only. A separate usage pool is useful
route metadata and portal context, but Faultline does not enforce account limits
or silently change correctness requirements to conserve usage.

## Consequences

- Triage, duplicate classification, and simple backend cleanup use Luna at
  `max` reasoning through T3.
- Visual validation defaults to Terra as a read-only classification task, while
  complex coding defaults to Sol at `xhigh`; both preserve the same run lineage.
- Tenant administrators retain full per-route model and reasoning control.
- Engine adapters must normalize model and plugin/tool capabilities and tolerate
  catalog changes.
- The Hub needs routing-policy controls and route/handoff visibility, while
  engine credentials and raw provider catalogs remain station-local.
- Existing completed triage and engine work is not reopened; the routing change
  is implemented and verified as a new bounded delivery goal.
