# Control M3: one dispatch, one decision, verified handoff

Run the isolated acceptance test from the project root:

```sh
node --experimental-strip-types --test --test-name-pattern='M3 bridge' tests/control-mcp-p0.test.ts
```

The fixture runs the pinned Pi loop, Pindie runtime and local MCP server. Model
responses are scripted; the MCP transport, Gate, workspace tools and file store
are real. No external provider, production project, or deployment is involved.

1. After a safe-idle preflight, send one keyed prompt. Drop its completed HTTP
   response below the SDK and recover by request ID over a separate connection.
   Check there was exactly one original dispatch. Do not re-send the prompt.
2. Check the recovered Task is waiting for a decision and has not created the
   note. Only surface the currently proven Gate. Before forwarding the answer,
   reconfirm the Gate and binding. Reject an outdated key without writing.
3. Forward the exact choice and wait for the same Task, not merely a native Run,
   to be done. Independently compare the sole output file with the chosen
   contents. Confirm the original dispatch did not claim the answer Run.

A reply to the Gate is a separate Control dispatch. It is not covered by the
original request ID's de-duplication; if that reply's delivery is uncertain,
observe and reconcile without auto-retrying. The original Run can stop at a Gate
with no assistant text. Neither that fact nor a Run settling decides whether the
overall Task is complete. Even a wait for settlement can return `human_gate`
while the answer Run is processing. Keep the submitted answer tied to that
occurrence, do not ask again, and verify the Task after the Run settles.

The two default tests use scripted **fixture** decisions. An opt-in pilot using
`PINDIE_M3_PILOT_DIR` and the test name `M3 live isolated pilot` instead exposes
the actual current occurrence in `pending.json` in a caller-created private
directory. The operator may provide exactly one `answer.json` (publish it by
atomic rename) with that occurrence ID and an explicit `summary` or `checklist`
choice. The test writes `result.json` only after independent verification. With
no answer after eight minutes, the fixture closes without forwarding a choice.
Do not reuse an answer for a new occurrence or assume the in-memory Session
survives a process restart.
