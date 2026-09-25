# pi-reload-self

Pi extension development helper that lets agents reload Pi and continue in the same session.

It registers one LLM-callable tool:

```ts
pi_extension_dev_reload_self({
  continuation_prompt: "Continue after reload...",
  confirm_state_loss: true,
})
```

## Warning

Reloading Pi can reset extension/module in-memory state, hot-loaded resources, timers, watchers, and other extension-maintained runtime state. Use this only when you explicitly want Pi to reload extensions, skills, prompts, and themes.

The tool requires `confirm_state_loss: true` so agents cannot queue a reload accidentally.

## Install

From GitHub:

```bash
pi install git:github.com/clankercode/pi-reload-self
```

For local development from this repository:

```bash
pi -ne -e ./src/index.ts
```

Or install the local package path:

```bash
pi install /path/to/pi-reload-self
```

## Tool behavior

`pi_extension_dev_reload_self` accepts:

- `continuation_prompt` — non-empty prompt sent after reload.
- `confirm_state_loss` — must be `true`.

Flow:

1. The tool validates the prompt and confirmation, then stores one encoded internal `/pi-reload-self-run ...` command as pending state.
2. On Pi's public `agent_settled` event, after the originating run and any automatic continuation work are finished, the extension dispatches that command with `expandPromptTemplates: true`.
3. Pi invokes the command's `ExtensionCommandContext`; because the agent is idle, it calls `await ctx.reload()`.
4. The reloaded extension runtime sends the continuation prompt as a follow-up user message.

The extension reloads in place; it does not create a new session. The pending command is consumed once at `agent_settled`, and is cleared if a session is replaced/reloaded before it settles. The command handoff uses Pi's public command-dispatch API; no Pi internal modules are patched and no manual editor submission is required.

## Reliability hardening

The dispatch handoff crosses two process boundaries that can each fail — the extension `sendUserMessage` binding and `ctx.reload()` itself — and `globalThis` survives across sessions, so every piece of stored state is guarded:

- **Failed reload discards the continuation.** `ctx.reload()` only emits `session_start` after the new runtime built successfully; a throwing reload would otherwise leave the continuation orphaned in `globalThis`, where the next session of any kind would inject our prompt into an unrelated session. On failure the continuation is cleared and an error is shown (nothing is sent).
- **Session replacement abandons a pending reload with a warning.** Every `session_start` (any reason: `startup`, `reload`, `new`, `resume`, `fork`) clears the pending command slot; a non-empty slot is reported as abandoned instead of dropped silently.
- **Continuation delivery is gated on `reason === "reload"`.** The stored continuation is delivered only when the session start was caused by our own reload. Any other reason discards it (with a warning if one was stored), so a stale continuation can never be injected into a fresh or foreign session.
- **Synchronous send failures re-queue, capped.** If the extension `sendUserMessage` binding throws synchronously at dispatch time, the full command is re-stored and retried at the next `agent_settled`, with a warning. After 3 send failures the pending command is discarded with an error instead of retrying forever.
- **Idle-guard refusals re-queue the reconstructed command, capped.** If the agent is no longer idle when the command handler runs, the handler re-stores `/<command> <token>` (reconstructed from the decoded payload — the real runtime passes only the post-space token to the handler, and a bare token would fail Pi's slash-command dispatch gate and be sent to the model as chat text). If another command was queued in the meantime, this one is abandoned with a distinct warning and no retry. Otherwise the refusal is counted per queued command; after 3 refusals the command is discarded with an error.
- **Attempt counters are per queued command.** Both counters reset only when a fresh tool call queues a new command — never at dispatch, because every refusal is preceded by a dispatch — and dropping a non-empty pending slot (session replacement) resets them too, so a stale counter can never shorten the budget of a later command.
- **`sendUserMessage` result is wrapped defensively.** The 0.87.1 extension binding returns `undefined` and swallows asynchronous errors internally, so every call goes through `Promise.resolve(...)` with a `.catch` that logs; synchronous throws are handled at the dispatch site (see above).

### Known limitations

- **Asynchronous internal send failures are undetectable from the extension.** When `sendUserMessage` fails inside Pi after returning (the 0.87.1 binding resolves `undefined` and swallows the error), the pending command has already been consumed; the reload is silently lost. Only synchronous throws can be recovered.
- **A hung `ctx.reload()` cannot be detected or interrupted** through the public extension API; the continuation stays stored and the session simply never emits the expected `session_start`.
- **Diagnostics are opt-in.** Set `PI_RELOAD_SELF_LOG` to any non-empty value to log dispatch/refusal/drop events (lengths and counts only, never prompt content) to `/tmp/pi-reload-self.log`, rotated at 1 MB. Logging is off by default.

## Compatibility

Requires Pi `>=0.84.2`. Pi's changelog identifies `ctx.reload()` in 0.52.9, `agent_settled` in 0.80.4, and `expandPromptTemplates` command dispatch in 0.84.2; 0.84.3 is the live-tested release for this extension.

## Development

```bash
npm install
just check
```

Individual commands:

```bash
just test
just typecheck
```

## Package manifest

This package declares its Pi extension entrypoint in `package.json`:

```json
{
  "pi": {
    "extensions": ["./src/index.ts"]
  }
}
```

## License

MIT
