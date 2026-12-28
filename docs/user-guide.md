# Using Faultline

An **incident** collects observations of a problem. A **run** is one
investigation into that problem. A **pull request** is a proposed change
in your Git host. Each has its own status. Start with the incident to
understand impact, open its run to inspect the work, then follow the PR
to review the actual change.

[Try the console](#try-the-console) · [Triage](#triage-an-incident) ·
[Investigate](#start-an-investigation) · [Inspect or steer](#inspect-and-steer-a-run) ·
[Approve](#review-a-publication-request) · [Follow a PR](#follow-the-change-to-merge) ·
[Mobile](#use-the-mobile-client)

## Try the console

If you already have a shared Hub, sign in with your organization's account
and [open the incident queue](#triage-an-incident). For a local trial use
a fresh development setup with a dedicated source folder and no live
repository assignments. You do not need to pair a Device for this example.

1. Follow [local setup](setup.md#1-try-the-local-stack). Leave `npm run dev`
   running. Open <http://127.0.0.1:9680> and create the local administrator.
2. In a second terminal at the repository root run `npm run seed` once.
   The [seed script](../scripts/seed.ts) sends four synthetic observations
   to the local broker. Never run it against a shared deployment.
3. Open **Incidents**. Clear restrictive filters. Find `checkout-api` and
   open the error about reading `total`. On a fresh store you should see
   two occurrences of that problem, plus separate `identity-worker` and
   `invoice-jobs` incidents.
4. In **Evidence**, compare the stack with the service and environment.
   In **Activity**, review the timeline. Choose **Acknowledge incident**,
   then check the updated record. Acknowledgement records that somebody
   saw the report. It does not establish that the defect is fixed.
5. Stop the local stack with Ctrl+C when finished. Running the seed again
   adds observations to the same store.

The sample repository names are placeholders. This exercise tests ingestion
and grouping. To run a real investigation, first [connect a test repository
and a Developer station](administration.md#prepare-a-developer-station).

## Triage an incident

**Incidents → Needs attention** shows work across the organization.
Use **All attention reasons** to narrow the list to decisions you can make.
An empty view may just mean your current filters exclude the report.

| Open this tab | Decide |
| --- | --- |
| **Overview** | Which service and environment are affected? Is the severity consistent with the impact and occurrence history? |
| **Evidence** | What did the source actually report? Check the message, stack or selected attachments before relying on a summary. |
| **Investigation** | Is work already queued, running or waiting for a decision? Follow the existing run first. |
| **Related** | Is this another symptom of a known issue? Compare the evidence and existing links. |
| **Activity** | Who changed the record, what did automation do and when did it happen? |

### Choose what happens next

- **Assign repository** if the incident lacks a destination. Choose the
  repository that owns the failure. Ask an administrator to onboard a
  missing repository or correct a recurring source mapping.
- **Acknowledge incident** to record review. Use **Close** when no further
  investigation is needed. Pick the reason that fits, such as **Irrelevant**,
  **Not an issue** or **Already addressed**. Closing stops incident
  automation and preserves history. Use **Reopen** if the decision changes.
- **Suppress this signature** only for a known noisy pattern. Check the
  matching scope and expiry. Matching telemetry still counts while
  suppression prevents new, reopened or escalated work for that signature.
  Use **Review signature suppression** to reverse it. Closing one incident
  alone does not create a suppression rule.
- For a suspected duplicate, open **Related → Grouping** and compare the
  suggested incident. **Merge** links the duplicate to the primary.
  **Dismiss** declines the suggestion. For an existing link choose
  **Open primary** to continue work there or **Separate** if the link
  was incorrect.

When several distinct symptoms need one fix, select eligible incidents
from the same repository for a combined investigation. Select the desired
primary first. The other incidents keep their evidence. Use grouping for
duplicate reports of the same problem.

## Start an investigation

> **Check publication mode first.** In **Repos**, open the destination and
> check **Publication → Mode**. A live repository can create a tracker issue
> before a model starts. **Ask for approval** governs PR creation. Dry runs
> can still execute commands, use model quota and edit an isolated worktree.

1. Open an eligible incident and choose **Start investigation** or **Start
   another**. Check for existing work first. A closed incident, a linked
   duplicate, missing repository or active investigation can block a launch.
   For telemetry use a production or staging environment. The `demo`
   example in the administration guide intentionally stops at ingestion.
2. For an email incident use **Promote issue**. Review the specific issue
   extracted from the message, select only relevant clean evidence and
   check what will be sent. The run receives a snapshot of that choice.
3. Leave **Model** on **Automatic** for policy-based routing or pick an
   available route and supported **Reasoning effort**. Give the station
   concrete reproduction details and success criteria. For example,
   “Reproduce checkout with an empty cart. Keep the existing response
   format and add a regression test for the total.” Exclude credentials.
4. Review **Babysit PR automatically**. It is selected by default and can
   generate additional review and repair turns on a supported GitHub PR.
   Clear it if you plan to handle feedback yourself.
5. Submit once, then open the linked run. A queued job waits for a suitable
   station. A duplicate or recurrence prompt means the station found
   existing tracker work. Compare the linked record with this occurrence
   before choosing whether to reuse or continue separately.

If dispatch stalls, check [run readiness](troubleshooting.md#an-investigation-does-not-start).
Launching again can create unnecessary work.

## Inspect and steer a run

In **Runs**, open the run and read the banner first. **Overview** gives the
current stage and next action. **T3** shows the retained session when
available. In **Changes**, inspect **Files**, **Provider links** and
**Artifacts**. **Verification** shows the command evidence. **Related**
connects the run to other records.

For queued work, **Manual priority** accepts 1–100. Higher manual values
come first, ahead of computed priority. Clear the field and save to
restore the computed order. Priority cannot make an unavailable station
eligible or interrupt a running job.

Check the commit, time, command and outcome. A model's report alone can be
the only evidence if no commands were configured. An earlier pass may
predate the most recent edit. Read the [selection rules](administration.md#choose-verification-commands)
before relying on a green result.

| Your intent | Action and effect |
| --- | --- |
| Let this turn finish, then intervene | **Pause after turn**. Use **Resume automation** when available after reviewing the result. |
| End active automation immediately | **Stop now** interrupts work. Queued instructions will not restart it automatically. Inspect retained changes before choosing a new action. |
| Give the model more context | Send a focused follow-up. Check the current session and pending instructions first. Additional turns may incur usage. |
| Send the current workspace through checks | **Submit current work** can interrupt an active engine turn and proceeds with the files as they stand. |
| Retry checks on retained changes | **Re-run verification** executes the configured checks again. **Resume pipeline** can continue from a valid previous pass without another model turn. |
| Start a new investigation attempt | **Restart investigation** repeats the investigation gates and can invoke the engine again. Check provider references first. |
| Override verification | **Accept and continue** explicitly bypasses verification and records the override. Use only after reviewing the risk and independent evidence. |
| Finish work on an existing PR | **Accept current work** is available when the run is no longer executing and already has a PR. The run waits for merge. |

Controls depend on permission, stage and retained workspace. Before
deleting a workspace, confirm that the change is published and no repair,
recheck or follow-up needs its files.

## Review a publication request

1. From the run's **Approval needed** banner, open **Details**. To find a
   previous decision, open **Settings → History → Approvals**.
2. Confirm the repository, destination branch, proposed PR, actual diff
   and latest verification. Check that the evidence covers the change and
   that the description contains no sensitive data.
3. **Approve** authorizes the displayed operation. **Reject** declines it.
   A changed patch or policy can invalidate the request. Refresh and inspect
   the new proposal before deciding again.
4. Return to **Changes → Provider links** and confirm the resulting PR.
   Approval does not merge it. Rejecting a PR proposal does not remove a
   tracker issue already created.

## Follow the change to merge

Review the feature branch and checks on the Git host. With automatic PR
monitoring enabled, Faultline can address medium-or-higher Copilot findings
and request another review. **Reviews clear** refers to the assessed
review and commit. Branch protection and required checks still apply.
Turning monitoring off cancels queued repair work and lets an active repair
finish.

Follow-up changes to an open PR can be pushed without repeating the full
verification suite. Use **Run verification** and compare the result with
the current head. If the PR closes unmerged, review the reason and decide
whether to continue or close the incident. Once all tracked requests merge,
check the run and incident again. Verify deployment and the original
symptom separately in your own release process.

**Reports** offers **Overview**, **Model landscape** and **Complexity
profile** views. Treat API cost as an estimate. **Follow-ups before merge**
counts additional submitted prompts, including automated repair prompts.
Tool calls and review polling do not add to that count. Incomplete history
can limit comparisons.

## Use the mobile client

Connect the app to your Hub's HTTPS origin and sign in through the same
identity provider. Open **Signals** to acknowledge or investigate an
incident, **Runs** for progress and decisions, and **Approvals** for
pending requests. **Commands**, **Agents** and **Config** depend on your
permissions. Open the current record from a notification before acting.
For a detailed patch review use the web console and Git host.

[Administration](administration.md) · [Troubleshooting](troubleshooting.md) ·
[Documentation index](README.md)
