# Rex owner MVP

Build with `cargo build --locked --features acp-wire --bin rat-rex-owner`. Rex's native terminal launch surface starts the owner. For example, from a Rex terminal:

```sh
rex run --shell=none -- /absolute/rat-rex-owner /private/short/chat create /absolute/agent ARG
```

The launcher assigns one absolute state directory per chat and gives that same path to its presenters. The parent directory must exist. Keep the path short enough for a Unix socket. The owner resolves its local Rex host, session, and block using `rex whoami` in the launched block. It records those IDs with the ACP ID, under exclusive ownership, before it answers discovery.

`rat-rex-owner DIRECTORY discover` returns the live binding. `rat-rex-owner DIRECTORY focus` focuses the registered block inside its Rex session. An explicit Rex UI client selection, if needed, belongs to the caller. A presenter can disappear and reconnect by discovering the same directory and replaying from its own cursor. Discovery and focus fail when the owner is unavailable.

The local bridge can invoke `rat-rex-owner DIRECTORY request` with JSON on stdin or send the same JSON directly to `DIRECTORY/sock`. Each socket connection writes one request of at most 64 KiB, shuts down its write side, and reads one JSON response through EOF. Socket responses have a `result` or `error` field. The CLI prints the result or exits with an error. The socket is for trusted local processes with access to the private directory.

| Request | Result |
| --- | --- |
| `{"op":"discover"}` | Protocol version, Rex location, and ACP session ID |
| `{"op":"replay","cursor":0}` | Completed turns from the cursor and the next cursor |
| `{"op":"submit","text":"hello"}` | Next cursor after the completed turn |
| `{"op":"events","cursor":0}` | Latest live turn snapshot, or `{"turn":null}` before a turn |
| `{"op":"events","turn_id":"…","cursor":2}` | Same snapshot with updates after the previous cursor |
| `{"op":"select_permission","turn_id":"…","permission_id":1,"option_id":"…"}` | `{"queued":true}` when the explicit selection is queued to the agent |
| `{"op":"stop","turn_id":"…"}` | `{"queued":true}` when ACP `session/cancel` is queued |

One prompt can run at a time. Keep `submit` in flight on its own connection and poll `events` on separate connections for live updates and questions. `replay` waits for the running submission to settle. A presenter may disconnect and poll the same owner's turn from another connection without resubmitting. A caller that loses the result should replay after the turn settles. If a reply could not be saved, the journal blocks further prompts until the owner is resumed.

The snapshot's `turn` has `id`, `active`, `stopping`, nullable `stop_reason` and `error`, `cursor`, `dropped`, `events`, and `permissions`. Poll with the returned turn ID and cursor to avoid duplicating updates. If the ID has expired, fetch the latest turn at cursor zero. If `dropped` is true, some earliest updates are unavailable. The live event window retains at most 128 events from the latest turn and discards older turns. Live events are lost on owner restart. Durable v1 replay still contains plain text turns. Event kinds are:

- `assistant_text` with `text`
- `tool_call` and `tool_call_update` with `tool_call_id`, `title`, and `status`. A null update field leaves that field unchanged.

`permissions` always contains the current pending questions, independent of the cursor. Each item has `permission_id`, the SDK's `tool_call` payload, and its `options` (ACP `optionId`, `name`, and `kind`). Show tool context and choices, then send the chosen `optionId` only after a user selection. The owner rejects stale turn IDs and invalid choices. It accepts ACP tool permission requests for the active session only. General questionnaires and other agent callbacks remain outside this slice.

A queued Stop is advisory until `stop_reason` is `cancelled`. Stop clears pending permissions with ACP's cancelled outcome. A confirmed cancelled submission returns `{"error":"ACP turn cancelled"}`, and replay includes its partial text. Use the live stop reason for the cancellation label because legacy replay has no status field. A turn has no overall time limit, but an agent that is silent for 30 minutes, or for 120 seconds after a Stop, is shut down. When an agent exits or is shut down, the partial reply is recorded with a note, or as cancelled after a Stop, and the next prompt restores the same ACP session in a new agent process. The prompt is never sent again. The final `submit` response or `replay` confirms journal persistence.

Run `rat-rex-owner DIRECTORY resume` explicitly inside the original Rex block to restart the worker with the recorded command, working directory, and ACP ID. A turn that was running when the owner was killed is closed with a note once the agent is restored, and a record that was cut short is removed. For recovery the launcher must keep that block alive, for example with a shell supervising the owner. If Rex removes the original block, its saved binding is unavailable. Keep secrets out of agent arguments because the launch configuration persists locally.

Run the bounded fixture with `cargo test --locked --features acp-wire`. With an installed Rex CLI, `RAT_TEST_REAL_REX=1 cargo test --locked --features acp-wire --test rex_owner -- --nocapture` starts a disposable server on a private socket and uses the same local ACP fixture. It leaves the normal Rex server and agent accounts alone.
