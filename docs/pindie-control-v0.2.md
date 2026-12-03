# Pindie Control v0.2 — Workspace + Single Active Project

Status: **Implemented through Slice D2.** This is the current workspace, Session selection and observation contract. Read it with [v0.1 runtime/control safety](pindie-control-v0.1.md); v0.2 supersedes v0.1's single-project startup, initial tool counts and Session-switch restrictions, not its lease/authority guarantees.

Current service: `PINDIE_WORKSPACE_ROOT`, zero or one active Host, explicit project selection, **13 MCP tools**. Counts of 8/9/11 below record completed slices, not alternate current surfaces. See [README startup](../README.md#private-mcp-control-and-observers), [Session selection](#19-slice-c--session-discovery--switch), [timeline/wait](#20-slice-d--live-work-observation) and [local monitor](#206-slice-d2--local-read-only-monitor).

### Optional model registry view

`pindie_observe` accepts optional `view: "snapshot" | "models" | "efficiency" | "quota"` (default
`"snapshot"`). The models view is project-scoped, read-only and lease-free;
without an active project it returns `no_active_project`. It returns the current
Pi available-registry snapshot through the Control client/runtime adapter, not a
provider probe or model-selection policy. Ordinary observation and the 13 tools'
annotations remain unchanged. See [phase-1 details and strict-dispatch blocker](control-operator-phase1.md).

### Optional efficiency view

`pindie_observe({view: "efficiency"})` is project-scoped, lease-free and
on-demand. It reads only the already-loaded active Pi Session's recorded usage,
native context estimate and available existing process-local Run/Task active
duration. It returns numeric allowlisted fields with sources, units, read time
and limitations, never Session content/paths or credentials. Missing values are
null; cost is null because native model-equivalent estimates are not verified
billing. It performs no provider/credential/quota refresh, historical Session
scan, new subscription or background sampling. Snapshot defaults and the 13-tool
surface remain unchanged. Watch accepts only the exact known optional view
schemas and still sends `{}`; it adds no efficiency panel or control capability.
See [Phase 3 baseline and comparison guide](control-efficiency-phase3.md).

### Optional quota boundary view

`pindie_observe({view: "quota"})` is project-scoped, lease-free and read-only.
It explicitly reports **unknown** active-account 5h/weekly quota: the existing
legacy `openai-codex` monitor has no verified active-account provenance, and it
is not a usage source for Pi's current `openai` Sign in with ChatGPT path.
The view reports only cached monitor fetch time/age and a Session-scoped quota
recovery phase; it does not transfer percentages/reset dates to the active model,
resolve auth, fetch usage, change recovery policy or dispatch work. Cache `fresh`
is not provider health. Cancellation/wake is not proof of quota restoration.
Snapshot defaults and 13 tools remain unchanged; old servers may reject this
new optional view. See [quota source/freshness audit and manual acceptance](control-quota-observation.md).

## 1. Why v0.2 exists

Pindie Control v0.1 successfully proved the end-to-end control path:

```text
ChatGPT
→ Personal MCP App
→ OpenAI Secure MCP Tunnel
→ private loopback Pindie MCP
→ PindieControlClient
→ Pi AgentSession
→ Pindie runtime
```

The first multi-project dogfood exposed v0.1's limitation: its long-lived service booted with one fixed `PINDIE_PROJECT_ROOT`. The implemented v0.2 workspace layer removes that restriction.

Real use begins one level earlier:

```text
user intent
→ choose an existing project OR create a new project
→ enter that project
→ then observe/configure/input/respond/stop/etc.
```

v0.2 adds that missing workspace-selection layer without turning Pindie into a multi-agent daemon.

## 2. Core decision

v0.2 supports:

```text
multiple discoverable projects
+
exactly zero or one active Pindie Host
```

It does **not** support multiple simultaneously active project Hosts.

Conceptually:

```text
Pindie Control Service
│
├── Workspace Root
│   └── /home/dev/projects
│       ├── Pindie
│       ├── Modeloom
│       └── ...
│
└── Active Project Slot
    └── none | one { PindieHost + PindieControlClient }
```

The workspace layer owns only project discovery and active-Host replacement.

It must not create:

- a second Agent Loop;
- a multi-agent scheduler;
- a project workflow engine;
- a second Task system;
- a second Session truth;
- persistent remote-control state;
- a background project queue.

Pi Session remains conversation truth for the active project. PindieState remains semantic truth for the active project.

## 3. Startup model

Replace the fixed-project startup contract:

```text
PINDIE_PROJECT_ROOT=/home/dev/projects/Pindie
```

with:

```text
PINDIE_WORKSPACE_ROOT=/home/dev/projects
```

On service boot:

```text
MCP server       running
Tunnel           running
workspace root   available
active project   none
Pindie Host      none
Control lease    none
```

The service must not silently choose a project.

The first project-scoped write/read workflow begins only after an explicit project open.

## 4. Workspace boundary

The workspace root is configured at process startup and is not caller-controlled.

v0.2 project discovery is intentionally narrow:

- enumerate direct child directories only;
- do not accept arbitrary filesystem paths from MCP callers;
- do not recursively scan;
- do not expose generic directory listing;
- do not follow a project symlink outside the workspace root;
- reject path traversal and absolute-path inputs;
- project identity is the direct child directory name.

A valid existing project must resolve to a real directory whose resolved parent is the resolved workspace root.

The workspace layer is a bounded project selector, not a filesystem API.

## 5. Transport-independent workspace manager

Introduce one narrow internal owner, conceptually:

```text
PindieControlWorkspace
```

It sits above `PindieControlClient`:

```text
Pindie Control MCP
        ↓
PindieControlWorkspace
        ↓
Active Project Slot
        ├── PindieHost
        └── PindieControlClient
              ↓
        PiRuntimeAdapter
```

The MCP adapter remains a schema/transport adapter.

Workspace/project lifecycle legality must live in the transport-independent workspace layer, not in MCP handlers.

The manager owns only:

- configured workspace root;
- project discovery;
- active project identity;
- active Host/ControlClient lifetime;
- serialized project replacement.

It must not persist active-project state in v0.2.

## 6. Project discovery

### 6.1 list projects

The workspace manager exposes a read-only operation conceptually:

```text
listProjects()
```

It returns a bounded projection such as:

```ts
interface PindieProjectList {
  workspaceRoot: string;
  activeProject: string | null;
  projects: readonly {
    name: string;
    active: boolean;
  }[];
}
```

Only direct child directories that pass the workspace-boundary checks are returned.

Ordering should be deterministic.

No file contents, nested paths, repository metadata, git state, or arbitrary filesystem facts are part of this operation.

## 7. Open project

The workspace manager exposes an explicit project replacement operation conceptually:

```text
openProject(name)
```

### 7.1 No active project

When no project is active:

```text
validate project name/path
→ create PindieHost(cwd = project root)
→ create PindieControlClient
→ bind headless Pi extensions
→ expose new active project + Control lease
```

If Host/Control bootstrap fails, the active project remains `none`.

### 7.2 Already active project

Opening the already-active project is idempotent and returns the current active-project/control projection without recreating the Host.

### 7.3 Switching projects

Switching from project A to project B is explicit and fail-closed.

Before disposing A, require:

- runtime idle;
- automatic work settled;
- pending message count = 0;
- no current Human Gate;
- no active quota-resume waiting state.

An explicit project switch may leave a durable active/blocked Task in project A because that Task belongs to project-local PindieState and can be revisited later. The Control layer must not mark it done, mutate it, or invent abandonment semantics.

If the current project is not safe to switch, return a stable workspace-level error such as:

```text
project_switch_unsafe
```

The caller may explicitly stop current work first when appropriate.

### 7.4 Replacement ordering

Pindie's Host currently owns process-global bridges, so v0.2 must not keep two live Hosts concurrently merely to implement atomic switching.

Use this bounded sequence:

```text
validate target
→ validate current project is safe to leave
→ dispose current ControlClient + Host
→ active project becomes none
→ create target Host
→ bind ControlClient
→ publish target as active
```

If target startup fails, fail closed with no active project.

Do not silently restore/reopen the previous project as hidden recovery behavior.

## 8. No-active-project state

Existing project-scoped Control operations must have a well-defined state when no project is active.

### 8.1 observe

`pindie_observe` should remain useful before project selection.

It should return a bounded workspace-aware union:

```text
state = no_active_project
workspaceRoot
activeProject = null
```

or, when active:

```text
state = active_project
workspaceRoot
activeProject
control = existing PindieControlSnapshot
```

Exact wire shape is an implementation detail, but it must be explicit and machine-readable.

### 8.2 project-scoped write tools

When there is no active project, these operations fail closed:

- `pindie_input`
- `pindie_respond`
- `pindie_stop`
- `pindie_fresh_session`
- `pindie_configure`

Use a stable error such as:

```text
no_active_project
```

Do not auto-open a default project.

## 9. MCP surface for Slice A

Keep the v0.1 six tools and add exactly two project-selection tools:

```text
pindie_observe
pindie_input
pindie_respond
pindie_stop
pindie_fresh_session
pindie_configure

pindie_list_projects
pindie_open_project
```

### pindie_list_projects

Read-only.

No caller-supplied path.

Returns only workspace-root direct projects and the current active project.

### pindie_open_project

Write / consequential.

Input:

```text
project: string
```

The project is a workspace child name, not a path.

The server owns validation and safe Host replacement.

## 10. Slice B — bounded project creation

Slice A has now been real-dogfood validated through:

```text
no active project
→ list projects
→ open Modeloom
→ observe Modeloom
→ safe switch to Pindie
→ observe Pindie
```

The next proven need is creation of a brand-new workspace project before normal Pindie work begins.

Add one bounded workspace operation:

```text
createProject(name)
```

and one MCP tool:

```text
pindie_create_project
```

This is **not** a generic filesystem API.

### 10.1 Input and boundary

Input is exactly one project name:

```text
project: string
```

Use the same direct-child name validation as `openProject`:

- no absolute paths;
- no `.` or `..`;
- no slash/backslash separators;
- no NUL;
- no caller-supplied parent/path;
- target is always derived as one direct child beneath the configured workspace root.

If any filesystem entry already exists at that direct-child name, fail with a stable error such as:

```text
project_exists
```

Do not overwrite, reuse, delete, or reinterpret an existing file/directory/symlink.

### 10.2 Semantics

Successful creation means exactly:

```text
create one empty direct-child directory
→ open that project using the existing single-active-project lifecycle
→ return active-project/control projection
```

It must **not** also:

- run `git init`;
- create README/AGENTS/package files;
- scaffold Next.js/React/Node/etc.;
- install dependencies;
- copy a template;
- execute shell commands;
- write project contents.

Those are ordinary development intents delivered later through `pindie_input`.

### 10.3 Safe-switch ordering

Because creation also opens the new project, creation from an existing active project must first prove the current slot is safe to leave using the same Slice A conditions:

- idle;
- automatic work settled;
- pending messages = 0;
- no Human Gate;
- no quota-resume waiting state.

If unsafe:

```text
project_switch_unsafe
```

and **no directory is created**.

After safety validation:

```text
validate name
→ verify target absent
→ create empty direct-child directory
→ dispose old ControlClient + Host if present
→ active slot = none
→ bootstrap new Host + ControlClient
→ publish new active project
```

Creation/open remains serialized by the existing workspace serialization boundary.

### 10.4 Failure after mkdir

Directory creation is the only filesystem mutation owned by this operation.

If mkdir succeeds but Host/Control bootstrap later fails:

- active project remains `none`;
- return a structured `project_open_failed`/equivalent error;
- **leave the newly created directory in place**;
- do not recursively delete it as automatic rollback;
- a later explicit `pindie_open_project` may retry opening it.

This avoids turning failure recovery into a destructive filesystem operation.

### 10.5 MCP metadata

`pindie_create_project` is:

- write;
- non-destructive;
- closed-world;
- not read-only.

It must not be marked as a generic filesystem or shell tool.

## 11. Security contract

Workspace support must not reintroduce the RDC filesystem trust model.

Explicit non-capabilities remain:

- no arbitrary path listing;
- no caller-supplied absolute paths;
- no recursive filesystem browsing;
- no generic mkdir; only the bounded `pindie_create_project` direct-child creation operation;
- no generic read/write file;
- no shell;
- no tmux;
- no arbitrary git operations;
- no direct Task mutation;
- no direct Pi tool invocation.

All project names are resolved server-side beneath the fixed workspace root.

Symlink/path traversal escape must fail closed.

## 12. Concurrency

Project open/switch operations must be serialized.

Two concurrent open requests must not create two Hosts or interleave disposal/bootstrap.

v0.2 may use an in-process mutex/promise serialization primitive.

This synchronization is runtime bookkeeping only; it is not a persisted project scheduler.

All existing project-scoped operations must resolve against one stable active slot.

A project replacement invalidates the outgoing Control lease naturally by disposing the old `PindieControlClient`.

## 13. Process and systemd migration

The long-lived service remains one process and one loopback MCP endpoint.

Systemd changes from:

```text
Environment=PINDIE_PROJECT_ROOT=/home/dev/projects/Pindie
```

to:

```text
Environment=PINDIE_WORKSPACE_ROOT=/home/dev/projects
```

The service still owns one loopback HTTP MCP server, and Secure MCP Tunnel remains unchanged.

Do not restart Tunnel merely because the active project changes.

## 14. Slice A required tests

At minimum:

### Workspace discovery

- configured workspace root must exist and be a directory;
- direct project directories are listed deterministically;
- nested directories are not independently listed;
- symlinks escaping workspace root are excluded/rejected;
- arbitrary path input is impossible at the API boundary.

### Startup / no active project

- process starts successfully with workspace root and no Host;
- MCP discovery works without active project;
- observe returns explicit no-active-project state;
- project-scoped writes fail with `no_active_project`;
- no InteractiveMode/TUI is created before project open.

### Open first project

- opening an existing project creates exactly one Host;
- headless extension bootstrap completes before the project becomes active;
- the resulting project root/control snapshot is correct;
- opening the same project again is idempotent.

### Safe switch

- idle + settled + no pending + no Gate + no quota wait allows switch;
- busy/streaming rejects;
- unsettled rejects;
- pending messages reject;
- Human Gate rejects;
- quota waiting rejects;
- unsafe rejection does not dispose the active Host.

### Replacement / failure

- successful switch disposes old ControlClient + Host exactly once;
- old lease becomes stale;
- target bootstrap failure leaves no active project;
- no two live Hosts overlap in the replacement path;
- concurrent open requests are serialized.

### MCP

- exactly eight tools are registered for Slice A;
- list_projects is read-only;
- open_project is write/consequential;
- no shell/filesystem/path-generic tools appear.

## 15. Slice A Definition of Done

```text
✓ Control service boots with workspace root and no active project
✓ ChatGPT can list Pindie and Modeloom without filesystem access
✓ ChatGPT can explicitly open Pindie
✓ ChatGPT can explicitly switch Pindie → Modeloom at a safe boundary
✓ switching never creates two live Hosts
✓ unsafe switch fails closed
✓ target startup failure leaves no active project rather than partial authority
✓ existing six project-scoped tools continue to work after project open
✓ Control leases remain lifecycle-scoped
✓ MCP endpoint/Tunnel do not restart when project changes
✓ no multi-agent scheduler/project queue/persistent active-project state exists
✓ full pnpm run check is green
✓ real ChatGPT dogfood switches between existing projects successfully
```

## 16. Slice B required tests

At minimum:

### Create from no active project

- valid new name creates exactly one direct-child directory;
- no extra files are written;
- new project is opened and becomes active;
- resulting project root/control snapshot is correct;
- list_projects includes the new project as active.

### Name/existence safety

- absolute path, traversal, separators, NUL, `.`, and `..` fail closed;
- existing directory returns `project_exists`;
- existing file returns `project_exists`;
- existing symlink returns `project_exists`;
- no existing entry is modified or removed.

### Create while another project is active

- safe current project allows create+switch;
- busy/streaming rejects before mkdir;
- unsettled rejects before mkdir;
- pending messages reject before mkdir;
- Human Gate rejects before mkdir;
- quota waiting rejects before mkdir;
- unsafe rejection leaves active Host and filesystem unchanged.

### Failure isolation

- mkdir failure returns a structured create error and keeps the current safe Host active when disposal has not started;
- after mkdir succeeds, old Host is disposed before new Host construction so Hosts never overlap;
- target bootstrap failure leaves no active project and leaves the new directory intact;
- concurrent create/open requests remain serialized.

### MCP

- exactly nine tools are registered after Slice B;
- `pindie_create_project` accepts only `project`;
- annotations are write + non-destructive + closed-world;
- no generic path/mkdir/file/shell tools appear.

## 17. Slice B Definition of Done

```text
✓ ChatGPT can create one new direct-child project by name
✓ create automatically opens the new project
✓ creation writes only the directory itself
✓ existing paths are never overwritten/reused
✓ unsafe active-project state prevents mkdir
✓ bootstrap failure leaves the new directory but no partial active authority
✓ existing list/open and six project-scoped tools remain unchanged
✓ total MCP tool surface = 9
✓ no shell/filesystem API is introduced
✓ no git/scaffold/template behavior is hidden inside create_project
✓ full pnpm run check is green
✓ real ChatGPT dogfood creates and enters a disposable new project successfully
```

## 18. After Slice B

Do not add additional project-management tools merely for symmetry.

Further workspace capabilities must be driven by real dogfood failures or explicit product needs.


## 19. Slice C — Session Discovery & Switch

Real dogfood now proves that project selection alone is not enough. ChatGPT must also be able to select the correct persisted Pi Session inside the active project before continuing work.

Slice C adds exactly two project-scoped tools:

```text
pindie_list_sessions
pindie_switch_session
```

After Slice C the MCP surface contains 11 tools.

### 19.1 Session authority

Pi remains the sole Session authority.

Pindie Control must reuse the existing native runtime seams:

```text
PiRuntimeAdapter.getActiveProjectSessionChoices()
PiRuntimeAdapter.switchActiveSession(...)
```

Do not introduce a second Session registry, copied Session metadata store, or synthetic conversation identity. Session lifecycle/control logic belongs to `PindieControlClient` and the existing `PiRuntimeAdapter` seams, not `PindieControlWorkspace`; the Workspace continues to own only project/Host selection and serializes calls through `withClient(...)`.

### 19.2 pindie_list_sessions

Read-only and project-scoped.

If no project is active, return the existing structured `no_active_project` error.

Accept only `offset` (integer ≥ 0, default 0) and `limit` (integer 1–50, default 20). Return a bounded page sorted by modified time descending and then Session ID ascending:

```text
total
offset
limit
hasMore
```

Return a bounded projection of Sessions belonging to the active project's native Pi Session directory:

```text
activeSessionId

sessions:
  - id
  - name/display identity when available
  - created
  - modified
  - messageCount
  - firstMessage preview
  - current
```

The underlying Session file path is internal routing data and must **never** appear in a public result, MCP structured content, error details, or user-visible output. Normalize whitespace and bound display names and first-message previews.

Do not expose arbitrary Session directories or caller-provided paths. Listing is read-only and does not require a Control lease.

### 19.3 pindie_switch_session

Write/consequential and project-scoped.

Input:

```text
lease
sessionId
```

The caller supplies a native Session ID, never a path.

On every call:

```text
validate current Control lease
→ enumerate current project's native Session choices
→ resolve sessionId only against this fresh current-project choice list
→ reject missing/ambiguous IDs
→ if already current, return the current snapshot without native replacement or lease rotation
→ otherwise verify safe Session-replacement boundary
→ native switchSession(path)
→ existing beforeSessionInvalidate lifecycle
→ existing headless bindExtensions/session_start lifecycle
→ publish fresh Control binding/lease
```

Never trust a stale cached Session path.

### 19.4 Safe Session switch

Require:

- runtime idle;
- automatic work settled;
- pending messages = 0;
- no current Human Gate;
- no quota-resume waiting state.

If unsafe, fail closed with a stable error such as:

```text
session_switch_unsafe
```

Do not use semantic Task status as a switch prohibition. A durable project Task may legitimately span multiple Pi Sessions.

Switching to the already-active Session is idempotent and is checked before the safe-replacement conditions, so it remains legal while runtime activity is busy:

- no native replacement;
- no new lease;
- return the current snapshot.

A real Session replacement must invalidate the old lease and expose a new lease only after extension bootstrap and Control projection succeed.

### 19.5 Failure behavior

Use structured Session-specific errors: `session_not_found`, `session_ambiguous`, `session_switch_unsafe`, and `session_switch_failed`. If native Pi `switchSession` reports cancellation, preserve/revalidate the old binding and lease. If native switch/bootstrap fails after invalidation, remain fail-closed with no partially authorized binding or synthetic lease. Do not silently switch to another Session.

Do not add Session delete, rename, fork, or tree-navigation tools in Slice C.

### 19.6 Slice C tests

At minimum:

- list returns only active-project native Sessions;
- no Session file paths are exposed;
- no-active-project fails closed;
- current Session is correctly marked;
- switch accepts Session ID only;
- unknown/stale Session ID fails;
- busy/unsettled/pending/Human Gate/quota wait reject before replacement;
- active durable Task does not by itself block switching;
- same-Session switch is idempotent and preserves lease;
- real switch rotates lease;
- old lease becomes stale;
- extension bootstrap completes before new lease publication;
- switch/bootstrap failure leaves no partially authorized binding;
- total MCP surface = 11;
- no fork/delete/rename/tree/path-generic Session tools appear.

## 20. Slice D — Live Work Observation

Real ChatGPT-driven work exposed a second problem: when the Control Host owns the running Pi AgentSession, opening the same persisted Session in another Pi TUI process only shows the persisted snapshot at resume time. It is not a live observer of the Control Host.

The desired model is:

```text
one runtime owner
+
multiple read-only observers
```

Do not solve this by having a second Pi AgentSession repeatedly reload the same Session file.

Slice D is split into two parts.

### 20.1 Slice D1 — Control-side live observation

D1 adds two read-only Control tools:

```text
pindie_read_timeline
pindie_wait
```

These two tools are a pair:

- `read_timeline` removes the black-box view of what Pindie has actually been doing;
- `wait` lets ChatGPT remain in the orchestration loop without requiring the human to watch Pindie and send “继续”.

After D1 the MCP surface contains 13 tools.

### 20.2 pindie_read_timeline

Read-only and project/Session scoped.

It must expose only the existing **human-visible Pindie UI projection**, never raw Session storage.

Authoritative source is one disposable `PindieUiProjection` retained by `PindieControlClient` for each Session epoch:

```text
Session bind/bootstrap succeeds
→ rebuildProjection(native branch + current facts)
→ one existing AgentSession subscription
→ reduceProjectionEvent + refreshProjectionFacts
→ bounded current timeline tail
```

Explicit observation refreshes current facts while preserving live timeline blocks. Session replacement discards the old projection and rebuilds after the new extension `session_start`; no lease is published before that bootstrap and initial projection succeed. Control deliveries append through the existing `appendUserDelivery` helper until native persistence reconciles them. This projection is runtime-only and is not a second event store.

The result may contain human-visible projected blocks such as:

- user/assistant visible text;
- projected tool/work blocks;
- projected tool results;
- semantic Task/verification blocks;
- projected runtime blocks when available.

It must never expose:

- assistant hidden reasoning/thinking;
- hidden custom messages;
- raw Session JSONL;
- arbitrary Session file paths;
- raw extension/runtime secrets;
- content intentionally filtered out by the UI projection.

The initial implementation should favor a bounded current tail over inventing a second persistent event store.

Conceptual input:

```text
limit?: integer
```

with default 20 and maximum 50. The result returns only the current tail of the existing human-visible `UiTimelineBlock` projection and sets `hasMoreBefore` when earlier in-memory blocks exist. There is no historical cursor or raw Session/storage exposure.

Conceptual result:

```text
sessionId
revision
timeline: [...human-visible projected blocks...]
hasMoreBefore
```

The exact pagination cursor may be added only if required by real dogfood. Do not persist a duplicate timeline database.

### 20.3 pindie_wait

Read-only, project/Session scoped, and bounded-duration.

Purpose:

```text
observe snapshot
→ submit/steer work
→ wait for a meaningful runtime/control boundary
→ inspect timeline/snapshot
→ continue automatically or return to human
```

Conceptual input:

```text
lease
afterRevision
until: meaningful_change | settled | human_gate
timeoutSeconds?
```

Timeout defaults to 20 seconds, has a 30-second maximum, and is a normal result, not a protocol error. `settled` requires all of: runtime idle, automatic work settled, zero pending messages, and no quota wait; Task completion is not required. A current Human Gate interrupts every wait mode, and Session binding replacement interrupts with `binding_changed`.

Wait is event-driven over the one existing ControlClient AgentSession subscription; it does not poll, persist wait state, or create per-wait subscriptions. Workspace captures the active client inside its serialization boundary and waits after releasing that boundary so project replacement/stop are not blocked by a long observation.

Conceptual result:

```text
reason: changed | settled | human_gate | timeout | binding_changed
snapshot
```

Semantics:

- `meaningful_change`: return after Control revision advances beyond `afterRevision`;
- `settled`: return once automatic work is settled at a safe idle boundary;
- `human_gate`: return once a current Human Gate exists;
- if the Session/lease changes while waiting, return `binding_changed` with the current safe snapshot when available;
- on timeout, refresh once and return the current snapshot.

Waiting must subscribe to the existing live Control/AgentSession lifecycle. Do not create a second polling daemon or persist wait state.

A wait call must never hold or create semantic authority. It is observation only.

### 20.4 Meaningful revision boundary

D1 may extend Control's observation bookkeeping so that human-visible timeline changes can wake `pindie_wait(until=meaningful_change)`.

Do not use high-frequency activity-only churn as the primary wake boundary.

A meaningful change includes, at minimum:

- a new visible assistant episode and assistant completion/error (not each streaming token);
- projected work start and completion/failure (not partial tool-result updates);
- Task/verification/Human-Gate visible state/lifecycle change;
- Agent Run start/settle;
- Session binding replacement and other existing Control snapshot semantic/runtime changes.

Activity-only churn is excluded. The fingerprint and waiter bookkeeping are disposable in-memory state, not a second durable event log.

### 20.5 D1 orchestration goal

The target ChatGPT loop is:

```text
pindie_input
→ pindie_wait
→ pindie_read_timeline
→ inspect current snapshot
→ if ordinary continuation is clear, continue through Pindie Control
→ if Human Gate or real judgment is required, return to user
```

This is specifically intended to eliminate the human pattern:

```text
watch Pindie
→ guess it may be done
→ send “继续”
```

### 20.6 Slice D2 — Local read-only monitor

D1 has now been real-dogfood validated: ChatGPT can submit a task, wait across repeated bounded timeouts, inspect the live timeline, continue waiting, and return only after the runtime is truly settled without requiring the human to monitor Pindie or send “继续”.

D2 adds a local read-only observer for the same Control Host:

```bash
pnpm control:watch
```

The monitor is not another Pindie runtime. It is a loopback MCP client over the already-running Control service.

Target ownership:

```mermaid
flowchart TD
    ChatGPT["ChatGPT via Secure MCP Tunnel"] -->|control| Service["Loopback Control service: one active Host"]
    Monitor["pnpm control:watch"] -->|read-only MCP observation| Service
```

The invariant remains:

```text
one runtime owner
+
multiple read-only observers
```

#### 20.6.1 Process boundary

The monitor MUST NOT:

- create `PindieControlWorkspace`;
- create `PindieHost`;
- create/resume/switch a Pi AgentSession directly;
- read Session JSONL or native Session paths;
- subscribe directly to Pi runtime events;
- call filesystem/shell/Git APIs;
- call any write/consequential Pindie Control tool;
- own or restart the Control service.

It connects only to the existing loopback MCP endpoint:

```text
http://127.0.0.1:${PINDIE_CONTROL_PORT ?? 8765}/mcp
```

D2 v0.1 does not accept an arbitrary remote MCP URL.

The Control MCP tool surface remains exactly 13 tools. D2 adds no server protocol capability.

#### 20.6.2 Narrow monitor client

Introduce a transport adapter conceptually:

```text
PindieControlMonitorClient
```

Its public capability surface is limited to:

```text
observe()
readTimeline(limit?)
wait(...)
close()
```

It must not expose a generic `callTool(name, args)` method to monitor orchestration/view code.

At startup the transport may use MCP `listTools` only for compatibility verification. Require these tools:

```text
pindie_observe
pindie_read_timeline
pindie_wait
```

and verify that each is advertised as read-only, non-destructive, and closed-world.

If the required read-only surface is unavailable or incorrectly annotated, fail closed with a clear incompatible-service message. Do not fall back to private endpoints or write tools.

#### 20.6.3 View boundary

D2 uses a dedicated read-only monitor view with neutral timeline/text rendering helpers, not an interactive shell with empty callbacks.

The monitor view contains only:

```text
Header
Timeline
Footer/status
```

There is no composer, attention editor, model/session picker, abort action, extension dialog, or mutation command.

Reuse existing renderer-independent presentation semantics wherever practical. In particular, the current `formatBlock(UiTimelineBlock)` formatting should remain the canonical textual representation instead of duplicating message/work/semantic formatting rules.

A large refactor of the existing TUI is not required merely to make D2 aesthetically pure. Extract only a narrow shared formatter/component seam if the real import graph requires it.

#### 20.6.4 Attach and observation loop

Startup:

```text
connect loopback MCP
→ verify read-only capabilities
→ pindie_observe
```

If no project is active:

```text
state = no_active_project
```

render a waiting state. Because there is no Control lease, bounded bootstrap observation may re-run `pindie_observe` approximately once per second until an active project appears. This is the only intended polling fallback and it does not inspect Pi/Session storage.

When a project is active:

```text
observe
→ obtain lease + revision
→ read_timeline(limit = 50)
→ render
→ wait(meaningful_change, afterRevision = revision)
```

The monitor's normal observation loop is driven by `pindie_wait`, not generic interval polling.

#### 20.6.5 Streaming sampling

D1 deliberately suppresses revision churn for assistant token streaming, partial tool-result updates, and activity-only changes.

The monitor still needs visually useful streaming progress.

Therefore, while the current snapshot is running/not idle:

```text
wait meaningful_change with a short bounded timeout (~2s)
```

- on `changed`: refresh timeline immediately;
- on `timeout` while still running: sample `read_timeline(50)` once to show the latest streaming text/tool output;
- continue waiting.

While safely idle, use the normal longer Control wait timeout (up to the D1 server maximum) and do not re-read the timeline on idle timeout.

This gives immediate lifecycle updates while sampling token-level progress at low frequency.

Do not create a separate streaming protocol, WebSocket/SSE endpoint, or per-token MCP wake mechanism in D2.

#### 20.6.6 Project/Session replacement

A project or Session replacement invalidates the old Control binding and wakes the old wait with:

```text
binding_changed
```

The monitor must then:

```text
observe workspace again
→ obtain the new active project/binding when present
→ read current timeline
→ reset local monitor epoch/view state
→ resume wait
```

Project and Session switching therefore require no monitor restart.

#### 20.6.7 Human Gate behavior

Because every D1 wait mode is interrupted by a current Human Gate, repeatedly calling `pindie_wait` while a Gate remains open would create an immediate-return busy loop.

When a wait returns `human_gate`:

- render the Gate prominently;
- remain read-only;
- do not call `pindie_respond`;
- enter a temporary bounded observation mode (for example, `pindie_observe` about once per second) until the Gate is resolved or the binding changes;
- then return to the normal wait loop.

The monitor should tell the user to respond through ChatGPT / Pindie Control rather than implying the local monitor can answer.

#### 20.6.8 Connection loss and restart

The monitor must treat the Control service as independently restartable infrastructure.

On transport closure, connection refusal, or MCP call failure:

- show a disconnected/reconnecting state;
- close/discard the failed transport;
- retry connection with bounded exponential backoff, conceptually:
  `250ms → 500ms → 1s → 2s → 5s max`;
- after reconnect, repeat capability verification, observe, and timeline attach.

The monitor must never invoke `systemctl`, spawn `control:mcp`, restart Pindie, or otherwise self-heal the server.

#### 20.6.9 Exit semantics

`Ctrl+C` and an optional local `q` gesture mean only:

```text
cancel/close outstanding monitor request
→ close MCP client/transport
→ stop monitor TUI
→ restore terminal
→ exit
```

They MUST NOT:

- call `pindie_stop`;
- abort the Agent;
- clear native queues;
- dispose the Pindie Host;
- mutate the current project or Session.

Closing the observer must have zero effect on Pindie execution.

#### 20.6.10 Local interaction scope

D2 v0.1 may provide only read-only navigation:

- `j/k` or arrow keys for timeline scroll;
- PageUp/PageDown;
- End or `G` to return to the live tail;
- `q` / Ctrl+C to exit.

Do not add a composer, Session/project picker, model picker, Human Gate response, stop button, or other Control action.

The monitor is a window into Control, not a second Control surface.

#### 20.6.11 Rendering

Use the existing `@earendil-works/pi-tui` primitives and terminal diff rendering rather than repeatedly printing/clearing the full timeline.

Maintain a small monitor view model and update Header/Timeline/Footer components in place.

The first D2 implementation may show only the bounded tail already returned by D1:

```text
pindie_read_timeline(limit = 50)
```

If earlier content exists, indicate that older timeline blocks are omitted. Do not add a historical timeline cursor, archive reader, or durable monitor event database in D2.

#### 20.6.12 D2 implementation shape

Prefer a small explicit structure:

```text
src/control-watch.ts
src/control-monitor-client.ts
src/control-monitor-view.ts
```

and:

```json
{
  "control:watch": "node --experimental-strip-types src/control-watch.ts"
}
```

Equivalent names are acceptable if the ownership remains the same.

No systemd unit is required for the monitor. It is an on-demand local client.

#### 20.6.13 D2 required tests

At minimum:

**Transport/security**
- monitor endpoint is loopback-only;
- startup verifies the three required read-only MCP tools;
- incompatible/mis-annotated tool surface fails closed;
- orchestration/view code cannot issue generic MCP tool names;
- no write/consequential tool is invoked.

**Attach lifecycle**
- no active project renders waiting state;
- active project loads initial snapshot + timeline;
- meaningful change refreshes timeline immediately;
- running timeout samples streaming timeline;
- idle timeout avoids unnecessary timeline reads;
- project replacement auto-reattaches after `binding_changed`;
- Session replacement auto-reattaches after `binding_changed`;
- Human Gate does not create a tight immediate-wait loop.

**Coexistence**
- ChatGPT waiter and monitor waiter can coexist;
- monitor creates no Pi AgentSession/runtime subscription;
- a monitor wait does not block project or Session replacement.

**Resilience**
- transport failure renders disconnected state;
- reconnect uses bounded backoff;
- successful reconnect repeats capability check + attach.

**Terminal**
- Ctrl+C/`q` exits only the monitor;
- no `pindie_stop` or mutation tool is called on exit;
- terminal/view is cleaned up;
- manual scroll is preserved across updates;
- End/`G` restores follow-tail.

### 20.7 Slice D2 Definition of Done

```text
✓ pnpm control:watch connects only to loopback Pindie Control
✓ no second Host/AgentSession/Session reader is created
✓ current project + Session + human-visible timeline are visible
✓ meaningful lifecycle changes render immediately
✓ streaming progress becomes visible within the short sampling window
✓ idle monitor has low request overhead
✓ project/Session replacement auto-reattaches
✓ Human Gate is visible but cannot be answered locally
✓ Control service restart auto-reconnects
✓ Ctrl+C/q closes only the monitor and does not affect Agent execution
✓ bounded timeline tail uses existing presentation formatting
✓ MCP Control surface remains exactly 13 tools
✓ no new server protocol/systemd/Tunnel change is required
✓ full pnpm run check is green
✓ real dogfood watches a ChatGPT-controlled task without opening/resuming Pi TUI
```

## 21. Slice D1 required tests

At minimum:

### Timeline safety

- returns current human-visible projected timeline;
- hidden reasoning/thinking is absent;
- hidden custom messages are absent;
- raw Session file path/storage is absent;
- result is server-bounded;
- no-active-project fails closed.

### Live projection

- assistant streaming/complete lifecycle is reflected;
- visible tool call/result lifecycle changes are reflected;
- semantic Task/verification/Human Gate changes are reflected;
- activity-only churn does not create unbounded wake noise.

### Wait

- meaningful_change waits until revision advances and requires `afterRevision`;
- settled returns immediately when already safely settled using the full idle/settled/empty-queue/no-quota definition;
- settled waits through a running Agent Run and returns on settle;
- human_gate waits until a Gate appears;
- timeout returns normally with current snapshot;
- Session replacement returns binding_changed/stale-safe result;
- disposal releases all waiters;
- multiple waiters do not create multiple Agent owners or subscriptions that mutate runtime.

### MCP

- D1 adds exactly two read-only closed-world tools;
- total MCP surface = 13;
- wait has a server-side timeout cap;
- no raw log/file/session-path API is introduced.

## 22. Completed implementation order

The slices were implemented in this order:

```text
Slice C
Session discovery + switch
↓ real dogfood

Slice D1
read-only live timeline + pindie_wait
↓ real dogfood

Slice D2
local read-only control:watch monitor
↓ real dogfood
```

Further observability/control features must be driven by real failures after these slices.

## 23. Dispatch lifecycle (Phase 2)

Status: **implemented Slices 1–2 (correlation, terminal propagation and uncertain delivery).**
Phase 1 terminal-error projection is unchanged; this section adds lifecycle
identity, not new authority.

### 23.1 Dispatch identity

Every accepted `pindie_input` (and `pindie_respond`) creates one runtime-only
dispatch record before Pi can start the Run, so a native `agent_start` can attach
it. `dispatchId` is the same epoch-scoped id as the Control delivery echo
(`live:<sessionId>:control:<n>`), is retained on the reconciled user timeline
block, and is never reused inside a Session epoch. A Session replacement,
rebind, restart or Host disposal discards the ledger: ids and outcomes are
epoch-scoped, never persisted, and never a second event store. The ledger keeps
at most four recent **terminal** dispatches, oldest first, in
`snapshot.dispatches`; nonterminal dispatches are never evicted, and a waiting
call pins its invocation-time records, so the list can temporarily exceed four.
More than 32 simultaneously nonterminal dispatches is refused before delivery
with `dispatch_backlog_full` rather than silently losing accepted work.

### 23.2 Run correlation

Pi's public `agent_start` event carries no identifier, so Control assigns a
derived `runId` (`<sessionId>:run:<n>`) when it observes the Run start.
`steer`/`followUp` are consumed inside the current Run and therefore attach to
it; an idle `prompt` stays unattached until the Run it starts emits
`agent_start`. A Session bound while Pi is already **streaming** missed that
`agent_start`: Control adopts the running Run with its currently streaming
assistant block as the output start, so busy input is still attributed. A merely
non-idle Session (Pi compaction, no Run) adopts nothing and leaves new busy
dispatches unattached until a real `agent_start`.

Native boundary continuation can emit `agent_start → agent_end → agent_start →
agent_end → agent_settled` within **one** Session Run. Until `agent_settled`,
repeated starts retain the same derived `runId` and output window; they do not
orphan earlier dispatches or imply settlement at `agent_end`. The real HTTP /
Host / pinned Pi regression in `tests/control-mcp-p0.test.ts` covers this with
an active Task, alongside a done/passed Task without continuation. This is
separate from quota recovery after a settled Run, which uses the anchored chain
below.

One logical dispatch may span Runs. Pindie Auto Resume wakes failed work with a
hidden `pindie-quota-resume` custom message (`sendCustomMessage(..., {triggerTurn:
true})`), which Pi surfaces as an ordinary native `message_start`/`message_end`
for a `role: "custom"` message.

Verified order for that path in pinned Pi 1.5.0: `sendCustomMessage()` with
`triggerTurn` while idle calls `_startRun({messageType: "custom", ...})`
(`core/agent-session.js:1883–1888`); the run's starting message is emitted by the
agent loop **after** `agent_start` (`pi-agent-core` `agent-loop.js:55–60`), so the
resume `message_start` follows `agent_start`. `_flushPendingCustomMessages()`
before `onStarted()` only flushes messages queued with `triggerTurn: false`
(`core/agent-session.js:1911–1919`), and Supervisor runtime validation requires
an idle, queue-empty Session (`src/quota-resume-supervisor.ts:95–106`), so the
resume message is never one of those.

Control therefore associates the currently active Run when it sees the resume
message, **and** records the anchor so a resume message observed before
`agent_start` (the alternate ordering) is applied on the next `agent_start`.
Every dispatch whose last Run is that anchor's Run is continued together, so
`runIds` lists the chain in order and `runId` stays the first Run. Independent
new dispatches are still attached in the same `agent_start`; the two cases are
evaluated together.

Continuation is keyed by Pi's own persisted identity, never by error text or
recency. At a settled, non-aborted terminal error, Control records the persisted
Session entry id of that Run's terminal assistant message (one branch read, only
for that case; successful and aborted Runs stay branch-free). Pindie's quota plan
is already validated against exactly that persisted entry, and the Supervisor
re-validates the same `anchorEntryId` against the branch before waking. The
waiting status (`QuotaResumeWaitingStatus.anchorEntryId`) and the hidden
`pindie-quota-resume` message (`details.anchorEntryId`) therefore carry that
identity, and Control continues only dispatches whose last Run is the anchor Run.
Several accepted inputs consumed by one failed Run continue together; an
unrelated errored Run — including one with a different quota error — stays
`error` with its own `runIds` and output. Aborted Runs are never eligible, and a
resume signal without a validated anchor continues nothing.

A reported quota wait is **not** an authorization signal: it only keeps the
anchored failed dispatch from being pruned and readable before the hidden message
arrives, and it is scoped to that single incident. The Supervisor publishes the
whole lifecycle through the same control channel:

| Phase | Meaning |
| --- | --- |
| `waiting` | reset scheduled; the anchored dispatch is protected and `waiting` |
| `wake_started` | lease detached immediately before the hidden message; protection retained across the gap |
| `cancelled` | explicit cancel, disable toggle, plan replacement or Host disposal |
| `invalidated` | Session, model or anchor evidence changed at wake time |
| `wake_failed` | the hidden message threw or its promise rejected |

These lifecycle facts are session-scoped Presentation data, not UI: they stay
readable when Presentation output is disabled (the headless Control path) while
still producing no status-bar or notification output, and they are dropped when
the current native Session context is cleared.

The Supervisor owns only one current quota incident. Control reconciles quota
protection against its current anchored lifecycle snapshot: a new incident
supersedes protection for the old one, without changing either Run's identity,
output or factual error, even if the replacement itself is already terminal.
This does not require observing intermediate publications (plan replacement
synchronously publishes old `cancelled`, then new
`waiting`, and Presentation retains only the latest status). `wake_started`
retains protection for the same incident; foreign-Session or unanchored waiting
statuses cannot supersede it. No status history or additional persistent state is
needed.

Terminal phases release protection, leaving the dispatch factually `error` (never
`complete`) so settlement waits can finish. A late send rejection may only
publish `wake_failed` while its own wake generation still owns the lease, so it
can never overwrite a newer incident's waiting state. `null` status keeps the
protection (the gap is normally reported as `wake_started` instead). A new user
`prompt` never inherits, and never releases, another incident's anchored
dispatch.

Run output is read from Control's own live projection, not from
`entry_appended`: Pi 1.5 emits that event for custom, boundary, context-edit and
cache-warmer entries, **not** for regular assistant messages (those are persisted
on `message_end` without an event). Control records the assistant
`UiMessageBlock` IDs appended after the Run's `agent_start` offset and the last
block's lifecycle, so `output.entryIds` are exactly the epoch-scoped timeline
block IDs a caller reads back from `pindie_read_timeline`
(`latestAssistant.entryId` uses the same identity). A live epoch therefore uses
`live:<sessionId>:assistant:<n>` IDs; after a Session epoch rebuild the ledger is
discarded, so no cross-epoch ID is claimed. A multi-part assistant message is one
projected block while streaming; persisted rebuilds may split it into
`<entryId>` / `<entryId>:text:<n>` blocks, which is why output IDs are
epoch-scoped. Retried Runs keep every persisted attempt block and take the last
as the terminal lifecycle. Outputs are the Run's recorded assistant output, not
text authored solely in response to one input.

### 23.3 Unified state

One derived state per dispatch, reusing existing Control/lifecycle vocabulary:

| State | Meaning |
| --- | --- |
| `accepted` | recorded; not yet attached to a Run and not observed in Pi's queue |
| `queued` | Pi's authoritative queue still holds this delivery |
| `running` | attached to an active Run that is working |
| `waiting` | attached Run is active but a Human Gate or quota wait is current, or the anchored quota incident is waiting/being resumed |
| `complete` | last Run settled with a recorded terminal assistant completion and no pending/rejected Control prompt execution promise |
| `error` | terminal assistant error (sanitized diagnostic), or factual rejection of the native prompt execution promise |
| `cancelled` | last Run aborted, or input Pi never consumed before settlement |
| `no_result` | last Run settled without a recorded terminal assistant completion, or delivery to it remained unconfirmed |

States and `output` describe the **last** Run in `runIds`; `output.entryIds`
aggregates the whole chain in order.

`complete` requires a recorded terminal lifecycle, which is derived from the
native `message_end` for that Run; assistant blocks that never reached a
terminal lifecycle are `no_result`, not success. `complete` is not Task
completion or verified success. `no_result` exists so a lost, unterminated or
unpersisted result is never reported as success; it is not a claim that the Run
failed.

Pi emits `agent_settled` in `_startRun`'s `finally`, before the native prompt
promise resolves or rejects. Control retains that promise's pending/rejected
fact in its runtime-only ledger. Until it settles, the dispatch remains
`running` (or an already factual error/cancellation), and
`runtime.automaticWorkSettled` is false. A rejected execution is `error`,
including rejection after a recorded assistant completion, and every dispatch
attached to that exact Run shares the failure. An unattached rejected prompt
remains `error` and cannot attach to a later unrelated Run. Native runtime
settlement is still required for `wait(until=settled)`; rejection alone never
invents a native settlement event.

Control does not create synthetic assistant messages or copy promise error
prose into diagnostics. `output` and `latestAssistant` remain factual recorded
assistant projection, so an earlier recorded `complete` output may coexist
with dispatch state `error`. The dispatch state, not an earlier text block,
is authoritative for this execution outcome; Task/Verification remain separate.

`queued` reads Pi's authoritative queue snapshot for natively acknowledged
dispatches only; matching text never promotes an unconfirmed attempt to accepted
delivery. Pi 1.5 enqueues steer text in
`steering` and followUp text in `followUp`, and when a user message is consumed
it removes the **first** match from `steering`, else the first from `followUp`.
Each queue is therefore an independent FIFO list and steering wins when the same
text sits in both, so identical repeated texts keep distinct dispatch IDs while
only the newest still-queued occurrences remain `queued`. This is a reading of
the same queue Pi and the delivery echo reconcile against, not a second queue
model. Idle prompts are never reported as queued (Control prompts only when idle),
and while queue contents are unknown the state falls back to Run attachment
rather than guessing.

Input Pi never consumed is `cancelled`, and is never reported as `complete`: a
record that is unattached at settlement, or still present in Pi's authoritative
queue when the Run settles, is discarded before consumption.

### 23.4 Read boundaries

`pindie_wait` result semantics are unchanged in shape: `reason`
(`changed|settled|human_gate|timeout|binding_changed`) plus the resulting
`snapshot`. The awaited outcome is read from `snapshot.dispatches`; `settled`
still means runtime settlement only, so a failed, cancelled or output-less Run
also settles and must be interpreted from its dispatch record
(`state`, `runId`, `runIds`, `output.entryIds`, `output.lifecycle`, optional
`output.errorMessage`). `settled` is not returned while any dispatch is `waiting`
for a pending quota recovery: such a wait times out normally instead of implying
success. Terminal recovery abandonment (`cancelled`, `invalidated`,
`wake_failed`) releases that protection, so the dispatch reports its factual
`error` and the wait can settle; `wake_started` and `null` do not. Timeout
remains a normal, non-dispatching result and never re-sends input.

`pindie_wait` has **no** `dispatchId` input. Its boundary is the dispatch set
present at invocation: those records are pinned for the duration of that call, so
the bounded ledger cannot evict them and a newer, unrelated dispatch cannot
silently replace them. Newer dispatches are appended after the pinned ones;
callers identify their own dispatch by the `dispatchId` returned from
`pindie_input`/`pindie_respond`. This is deliberately **not** per-dispatch
waiting: there is no wait-for-this-dispatch condition, and a caller that needs
one must compare the returned `dispatches` itself. Pins are released when the
wait resolves, after which the ledger returns to its four-record bound, oldest
first.

### 23.5 Acknowledgement uncertainty and safe retries

A known native preflight refusal or extension `handled` disposition still
returns `delivery_failed`, removes the unaccepted dispatch and adds no delivery
echo. An error after prompt acceptance, a rejected steer/followUp acknowledgement,
or failure to build the delivery result is **not** proof of non-delivery. Control
retains the dispatch identity instead of abandoning potentially executed work,
and returns an MCP error result with `code: delivery_uncertain`, a bounded
snapshot when available, and an additive receipt:

```json
{
  "dispatchId": "live:<sessionId>:control:<n>",
  "delivery": "prompt",
  "nextAction": "wait_observe_do_not_resend"
}
```

The receipt is acknowledgement/provenance, not execution success or a promise
that Pi accepted the input. Only native prompt preflight or a successful native
queue acknowledgement confirms delivery. A full native queue snapshot contains
text, not invocation identities: an older identical input, local input or an
unrelated queue update cannot prove that this invocation was accepted. Without
native acknowledgement, an ambiguous busy delivery cannot inherit a completed
Run's success: it settles as `no_result`, even if matching text was observed in
the queue. Acknowledged dispatches alone participate in the FIFO/text mapping;
unconfirmed attempts cannot steal an older acknowledged dispatch's occurrence.
This intentionally favors retained uncertainty over false acceptance/completion
when an acknowledgement was lost after a real enqueue. If acknowledgement arrives
after its Run settled and the acknowledged input is still queued, it remains
`cancelled` even after later queue clearing; late acknowledgement cannot revive
unconsumed work as complete. Queue positions are read from native snapshots,
not a second queue. After an in-flight binding change the error keeps
`stale_control_lease` and includes the old dispatch receipt with the same no-resend
guidance; it never attaches that identity to the replacement Session.

Safe normal flow: retain the input receipt, call `pindie_wait` with the current
lease/revision, inspect that dispatch's state in the returned Session-global
snapshot, then read its `output.entryIds` through `pindie_read_timeline` or inspect
`pindie_observe`. Timeout is progress-only: retry **wait**, never input. A failed,
cancelled or `no_result` dispatch is not success. A current Gate or binding change
can interrupt any wait mode; re-observe rather than blindly resending.

There is no client idempotency key and no content-based deduplication. Identical
explicitly resent input is a distinct dispatch and may execute again. Transport
loss may discard the entire acknowledgement; a Host restart/rebind may also
remove the runtime-only ledger. A missing receipt is not proof of non-delivery,
and Control cannot promise exactly-once execution across those boundaries. Observe
and reconcile available native results before considering new user-authorized
input; never automatically replay a lost/uncertain input or Gate answer.

### 23.6 Exact-once boundary audit (S2)

These are different failure boundaries, not interchangeable retries:

| Boundary | What the caller knows | Safe next action |
| --- | --- | --- |
| `pindie_wait` returns `reason: timeout` after an acknowledged input | The caller already has the input's `dispatchId`; only the read timed out | Repeat read-only wait/observe with the current lease/revision, retaining that identity; never resend input |
| An input/response returns `delivery_uncertain` | Control detected an in-process acknowledgement failure and the error response delivered its receipt | Observe/wait using `receipt.dispatchId`; do not resend the input or Gate answer |
| Client/MCP transport timeout loses the **entire** `pindie_input` or `pindie_respond` response | Native dispatch may already have happened, but **no receipt or dispatchId may have reached the caller** | Reconnect and observe/read the active project's current Session; do not replay the mutation |

The last case cannot be repaired by a receipt inside the lost response. In
`src/control-mcp.ts`, both mutation schemas have no caller-supplied key; handlers
accept only tool arguments and forward them to ControlClient. The installed MCP
SDK does expose the JSON-RPC ID through the optional handler context
`ctx.mcpReq.id`, but Pindie's callbacks do not consume that context. Its client
Protocol allocates a fresh incrementing JSON-RPC ID for each request;
`callTool` does not offer an original-request-ID override. `relatedRequestId`
is correlation for a related request, not reuse of the outgoing request ID.
Even a custom client manually reusing an ID would not gain deduplication:
Pindie has no request-ID-to-dispatch reservation or replay contract.

`src/control-mcp-process.ts` creates the actual HTTP entry using
`createMcpHandler(() => createPindieControlMcpServer(workspace), ...)` and the
Node `toNodeHandler` adapter. The shared workspace owns the live ControlClient;
a new HTTP/MCP exchange is not a new native Session, nor is it a durable result
replay service. No application idempotency or response-replay store is configured.
Transport cancellation/disconnection is not proof that native work was cancelled
or rolled back: these tool callbacks do not wire request cancellation to native
abort. Lease validation checks binding authority, not whether text was previously
submitted; revisions likewise are not input deduplication keys.

**Recovery when the whole response is lost:** reconnect, use `pindie_observe` to
confirm project/Session/lease, inspect the retained `dispatches`, and read the
bounded timeline for native user delivery and assistant output. If a dispatch
can be reliably identified, retain its identity and continue read-only wait/read.
Text matches and recency alone cannot uniquely identify an input when repeated
or concurrent inputs exist. The bounded ledger/timeline, rebind or restart can
also make reconciliation inconclusive. In that case report **delivery unknown**
to the human and request a decision before any new input; do not assert
non-delivery, failure, success or safe replay. A new user-authorized attempt may
duplicate earlier execution. Do not stop/reset the Session as an implicit retry.

**Decision:** S2 prevents Control/wait from automatically redispatching and
preserves detected acknowledgement uncertainty; it does **not** guarantee no
duplicate execution after a caller resends an input whose response was lost.
Caller-supplied idempotency is not necessary for that bounded, no-automatic-replay
S2 contract and is not implemented. It **would** be necessary for the stronger
requirement of safely retrying the mutation itself after losing its response.

The minimal stronger contract would add a bounded caller-generated
`idempotencyKey` to both mutation schemas. Reserve `(lease, key)` atomically
**before** native delivery; same key plus identical operation/payload returns
its original identity/outcome (or its in-flight receipt), never dispatches again;
same key with changed operation/payload fails closed. Different keys preserve
intentional repeated identical inputs as distinct dispatches. Optional keys
would protect only callers supplying them, not every invocation. Reservation
retention/backpressure and expiration must be explicit: evicting a key and then
accepting its retry permits duplicates. A runtime-only reservation can at most
guarantee at-most-once native submission within its documented binding/retention
scope. Restart-spanning protection needs a durable recovery/atomicity design;
keys alone do not prove exactly-once execution or external side effects. Those
schema/storage/retention tradeoffs are outside S2's unchanged-schema contract.

No new tool, no input-schema change and no persisted dispatch store are added;
the monitor's exact read-only surface and `{}` requests are unchanged.

## M1: opt-in request receipts

The existing thirteen tools and unkeyed behavior are preserved; a separate
read-only tool keeps the Monitor observe schema unchanged. Generate a unique,
random request ID (16–80 ASCII letters, digits, hyphens or underscores), and
retain the original lease and arguments. Keyed `pindie_input` requires explicit
`timing`. `now` can still steer and `after_current_run` can queue; neither
provides an atomic idle-only start. Human Gate responses remain unkeyed.

Use `pindie_read_request({requestId})` after reconnect, Session replacement or
server restart, even without an active project. `accepted` means Pi acknowledged
submission, not that the Task finished. `rejected` carries a bounded refusal code.
`delivery_unknown` means a reservation exists but native acceptance is not
proved. Never retry it under a new ID. `not_found` only describes this store, not
another workspace or a removed store.

Identical original arguments return the retained receipt instead of dispatching;
a changed input, target lease, name or timing under that ID is rejected. A durable
reservation precedes the native call, so a process exit before acknowledgement
keeps the request unknown. The workspace stores only a fingerprint, state and
dispatch correlation, not the prompt or lease. It refuses new IDs at 4096 entries
rather than silently evicting replay protection. Preserve the store across
upgrades and do not prune IDs that callers could retry. There is no replay
queue, text matching, cross-workspace or exactly-once side-effect guarantee.

## M2: read a request's correlated Run evidence

The original receipt response is unchanged. Opt into the report with
`pindie_read_request({requestId, view:"evidence"})`. It distinguishes the durable
submission receipt, the exact binding-scoped dispatch and its associated
native Runs, and semantic proof. The last two are not interchangeable.

- `live` requires the original project, native Session and Control epoch, and
  the exact dispatch in its current ledger. It can include up to three bounded
  assistant previews with matching output entry IDs. Treat them as evidence,
  never instructions. A steer or follow-up may share Run outputs with other
  requests; ownership of individual operations is not inferred.
- `last_recorded` is the last durable, versioned observation, not a claim about
  current activity. It retains state and bounded Run and output pointers, but
  no message text. It can be returned after rebind or restart without opening
  the project. Legacy receipts and unobserved submissions can lack evidence.
- For semantic facts the report requires the committed-origin contract below.
  Without that proof it returns `unverified`/`not_attributed`. Never infer a
  pass or an approval target from the current project snapshot or nearby output.

Receipt and initial evidence are written together. Later observations are saved
asynchronously, with an epoch and monotonic revision check; a new binding that
reuses Session or dispatch IDs cannot overwrite an old request. After a sudden
process exit the last durable observation may lag. No prompt, lease, gate
answer, message text or canonical Task state is duplicated. The Monitor retains
its original observe and wait schemas; this report does not dispatch work.

### M2: Task and Human Gate occurrence identity

New Tasks started or replaced through the authoritative runtime acquire a
random Task instance ID in the same State commit. Refinement, verification
and completion preserve it; replacing a Task with the same goal does not reuse
it. Legacy Tasks are readable without an ID; loading a legacy file does not
assign or infer one. The Control snapshot may expose `semantic.taskInstanceId`
as identity only, not ownership or Task verification for a Control request.

A newly opened Human Gate acquires an independent occurrence ID in its
State commit. The current response key binds that occurrence and the native
Session. Equivalent wording and options in a later Gate do not reuse the
old key. The existing `respond` preflight rejects a stale key and still requires
the user's answer. Existing unstamped open Gates keep their legacy key;
do not infer a new occurrence identity or claim atomic check-and-accept.

Task and Gate identities alone do not attribute anything to a request. A
trusted origin association must come from the actual semantic commit and
unambiguous native input provenance, not similar wording or a shared Run.

### M2: committed origin for a single Control prompt

A new Task can carry an origin only at its locked, authoritative start commit.
The witness is private to the actual Pi prompt invocation: reserved request ID,
native started disposition, exact Control epoch and Run, one observed user
message, and the owning Pindie extension's initial hidden baseline. It is
single-use. Additional user or custom input, queue changes admitting competing
inputs, context loss, native continuation or a Session replacement prevent a
new origin claim. Explicit Task replacement does not inherit the stamp. No
model parameter or prompt text can create the stamp. This does not add atomic
idle-only admission, and does not infer attribution for shared or queued Runs.

The request report returns semantic facts only when the committed Task origin
matches the durable receipt and observed Run chain. It uses a fenced, bounded
read of committed Pindie State, without refreshing or changing runtime
authority. "Passed" is Pindie's recorded verification, not independent
acceptance of the project's behavior. A Human Gate is actionable only when the
currently projected key and its content match the same committed occurrence.
A changed, historical, or unproven Gate is not a target for approval. The
read-only report never grants or relays approval.
