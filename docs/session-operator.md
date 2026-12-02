# Session events, parked research, and provider transitions

Gordon's local session commands inspect metadata, not a reconstruction of a provider prompt or a receipt for a money movement. These commands do not call a model or reconnect an exchange. They use the local owner-controlled Gordon stores, not a network endpoint. An exact scope or cursor identifies evidence, not authority to execute or approve anything.

## Reconnect to a session timeline

The TUI's `/session-events` shows the current thread and known single-exchange account scope. Copy its `scope_…` and `Next cursor` for local headless inspection. Use `/session-events offline` for the separate offline research and settings scope. Legacy turns, accounts without a stable identity, and mixed or broker-only accounts are not projected into a neighboring scope.

```text
gordon session events --scope ID
gordon session events --scope ID --after CURSOR --limit 48
gordon session status --scope ID --turn ID
```

The journal appends typed events ordered by a monotonic cursor in each scope. Event order is local observation order. Tool entries carry only names, call IDs, and completion indicators, never arguments or raw results. No transcript text, reasoning, credentials, or approval objects enter the journal. Turns explicitly distinguish accepted, running, completed, failed, and recorded interruption. A missing terminal event does not establish that the work is still running, that it finished, or that it is safe to retry. Older events are not reconstructed from model narration.

Reconnection replays at most 128 events per request. A larger gap returns a retained projection of up to 16 recent turn states and the latest provider selection receipt, with an explicit skipped count and a fresh cursor. Cursors from a different scope or ahead of the journal are rejected. The projection preserves local turn state but does not restore authority. The older scoped `/recovery` remains available for retained transcript entry references. There is no automatic garbage collection of journal rows in this version. Local journal write failures do not retry an action; use the other evidence surfaces when an expected event is missing.

For a gateway submission use the session, queue ID, and original request ID from the receipt:

```text
gordon session command-status --session ID --queue-id N --request ID
```

An accepted acknowledgment categorically is not terminal. The poll reads the exact durable queue row and, when attributable, returns the linked turn/scope for cursor replay. Queue completion means the local handler returned. Queue failure means the external effect is unknown. A connection loss never makes it safe to submit another order. Exceptions can be retried only for the existing crash-retry-safe command allowlist. Headless message and structured-message modes journal the enclosing turn's lifecycle, not intermediate streamed tool events. The TUI records tool events on its streaming path.

## Park offline research

Only `dataset-review`, `frozen-study-review`, `backtest-report`, and `eval-evidence-review` tickets are accepted. `--work` is a stable local research artifact or work identifier, not a command, prompt, or file path to execute. The thread and resource create a distinct **offline** scope, even when the ordinary TUI conversation has an exchange attached.

```text
gordon session park --thread ID --resource ID --workflow dataset-review --work ID --wait data --requires SHA256
gordon session inspect --scope ID --park ID
gordon session resume --scope ID --park ID --operator ID --snapshot ID
```

The data prerequisite is a predeclared candle digest. Resume rereads the named local snapshot, checks the recorded digest and recomputes it from the stored bars. It does not fetch or backtest the snapshot. For a human blocker use `--wait human --requires QUESTION_ID` and pass `--answer FILE` when ready. The file is local UTF-8 JSON with an exact `formatVersion` of `1`, `scope`, `parkId`, `questionId`, and a nonempty `answer`. Only its digest and question identity are retained in the continuation. This is separate from the legacy in-process question waiter, which is not revived. The CLI does not ingest questions or answers into a future prompt.

Resume asks the local operator to type a digest of the exact parked record, satisfied prerequisite, actor label and optional requested provider/model selection. It rechecks the prerequisite afterward and atomically records one continuation for the park. This is a new **context-only** receipt, not a resumed model session, a started job, a restored trading approval, or a retry. The operator must explicitly start any later read-only research using the intended inputs. No parked ticket can spawn an agent, submit a command, or arm execution.

## Inspect a provider selection

The TUI `/model` command and picker record the previous and next configured provider/model when a selection changes. The UI prints the exact selection ID and scope. Inspect them with:

```text
gordon session transition --scope ID --selection ID
```

Configuration and effective serving are different. Workflow routing, resolved defaults and fallbacks can change which backend handles a request, so effective serving is reported as unavailable by this command. The existing ordinary `/model` command makes a new invocation on the same logical Gordon thread and can use that thread's local conversation history. It is not a provider-native resume, and it is not the isolated handoff mechanism. The separate offline context-only receipt carries only evidence references and never passes prior messages, provider credentials or approvals across providers. Select `--provider ID --model ID` on a research resume to record the proposed destination without contacting it. Without a verified native continuation handle, native resume is unavailable even for the same selected provider.
