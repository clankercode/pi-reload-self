import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";

import extension from "../src/index.ts";
import { log } from "../src/log.ts";
import { encodeReloadPayload } from "../src/payload.ts";
import {
  refusalCount,
  sendFailureCount,
  storePendingReloadCommand,
} from "../src/runtime-reload.ts";

const COMMAND_NAME = "pi-reload-self-run";
const CONTINUATION_SLOT = "__piReloadSelfContinuationPrompt";
const PENDING_SLOT = "__piReloadSelfPendingCommand";
const LOG_FILE = "/tmp/pi-reload-self.log";

interface RegisteredCommand {
  description: string;
  handler: (args: string, ctx: FakeCommandContext) => Promise<void> | void;
}

interface RegisteredTool {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: { continuation_prompt: string; confirm_state_loss: boolean },
  ) => Promise<{ content: Array<{ type: "text"; text: string }>; details: unknown }>;
}

interface FakeCommandContext {
  reload: () => Promise<void>;
  isIdle: () => boolean;
  ui?: { notify: (message: string, level: string) => void };
}

type SettledHandler = (event: unknown, ctx: {
  isIdle: () => boolean;
  ui?: { notify: (message: string, level: string) => void };
}) => unknown;
type SessionStartHandler = (event: unknown, ctx: {
  ui?: { notify: (message: string, level: string) => void };
}) => unknown;

// Faithful replica of the real handler args shape: on Pi 0.87.1,
// _tryExecuteExtensionCommand (agent-session.js:1336-1348) splits at the first
// space and passes `args = text.slice(spaceIndex + 1)`. Command tests must use
// this bare-token shape, otherwise they hide re-dispatch bugs (a bare token
// would fail the dispatch gate `text.startsWith("/")`, agent-session.js:1218).
function realRuntimeArgs(fullText: string): string {
  const spaceIndex = fullText.indexOf(" ");
  return spaceIndex === -1 ? "" : fullText.slice(spaceIndex + 1);
}

function clearSlots(): void {
  for (const key of Object.keys(globalThis)) {
    if (key.startsWith("__piReloadSelf")) delete (globalThis as Record<string, unknown>)[key];
  }
}

async function loadExtension(
  sendUserMessageImpl?: (content: string, options?: { deliverAs?: string; expandPromptTemplates?: boolean }) => unknown,
  opts?: { keepSlots?: boolean },
) {
  // keepSlots simulates the next runtime picking up state restored in
  // globalThis, which survives the reload.
  if (!opts?.keepSlots) clearSlots();

  const commands = new Map<string, RegisteredCommand>();
  const tools = new Map<string, RegisteredTool>();
  const sentUserMessages: Array<{
    content: string;
    options?: { deliverAs?: string; expandPromptTemplates?: boolean };
  }> = [];
  const handlers = new Map<string, Array<(...args: never[]) => unknown>>();

  const fakePi = {
    registerCommand(name: string, command: RegisteredCommand) {
      commands.set(name, command);
    },
    registerTool(tool: RegisteredTool) {
      tools.set(tool.name, tool);
    },
    sendUserMessage(content: string, options?: { deliverAs?: string; expandPromptTemplates?: boolean }) {
      sentUserMessages.push({ content, options });
      // Default: return undefined like the real 0.87.1 extension binding
      // (agent-session.js:2406), so every dispatch test exercises that path.
      return sendUserMessageImpl ? sendUserMessageImpl(content, options) : undefined;
    },
    on(name: string, handler: (...args: never[]) => unknown) {
      const existing = handlers.get(name) ?? [];
      existing.push(handler);
      handlers.set(name, existing);
    },
  };

  await extension(fakePi as never);

  return { commands, tools, sentUserMessages, handlers };
}

test("registers pi_extension_dev_reload_self tool and internal command", async () => {
  const { commands, tools } = await loadExtension();

  assert.ok(commands.has("pi-reload-self-run"));
  assert.ok(tools.has("pi_extension_dev_reload_self"));
  assert.match(
    tools.get("pi_extension_dev_reload_self")?.description ?? "",
    /reset extension\/module in-memory state/,
  );
});

test("tool refuses to queue reload without explicit state loss confirmation", async () => {
  const { tools, sentUserMessages } = await loadExtension();
  const tool = tools.get("pi_extension_dev_reload_self");
  assert.ok(tool);

  const result = await tool.execute("tool-1", {
    continuation_prompt: "continue after reload",
    confirm_state_loss: false,
  });

  assert.deepEqual(sentUserMessages, []);
  assert.match(result.content[0]?.text ?? "", /confirm_state_loss: true/);
});

test("tool defers command dispatch until agent_settled and dispatches it once", async () => {
  const { commands, tools, sentUserMessages, handlers } = await loadExtension();
  const tool = tools.get("pi_extension_dev_reload_self");
  const command = commands.get("pi-reload-self-run");
  const settled = handlers.get("agent_settled")?.[0];
  assert.ok(tool);
  assert.ok(command);
  assert.ok(settled);

  const result = await tool.execute("tool-1", {
    continuation_prompt: "  continue after reload  ",
    confirm_state_loss: true,
  });
  const duplicate = await tool.execute("tool-2", {
    continuation_prompt: "a second continuation must not replace the first",
    confirm_state_loss: true,
  });
  assert.deepEqual(duplicate.details, { queued: false, reason: "already-queued" });

  // Tool execution only records pending state; it must not dispatch while the
  // originating agent run is active.
  assert.deepEqual(sentUserMessages, []);
  await settled({} as never, { isIdle: () => false } as never);
  assert.deepEqual(sentUserMessages, []);

  await settled({} as never, { isIdle: () => true } as never);
  const queued = sentUserMessages[0] as {
    content: string;
    options?: { deliverAs?: string; expandPromptTemplates?: boolean };
  };
  assert.equal(sentUserMessages.length, 1);
  assert.match(queued.content, /^\/pi-reload-self-run [A-Za-z0-9_-]+$/);
  assert.deepEqual(queued.options, { deliverAs: "followUp", expandPromptTemplates: true });

  // The settled handler is one-shot for this pending command: a second idle
  // settle with nothing queued dispatches nothing (exactly-once).
  await settled({} as never, { isIdle: () => true } as never);
  assert.equal(sentUserMessages.length, 1);

  let reloaded = false;
  await command.handler(queued.content, {
    isIdle: () => true,
    reload: async () => {
      reloaded = true;
    },
  });
  assert.equal(reloaded, true);
  assert.match(result.content[0]?.text ?? "", /agent_settled/);
  assert.deepEqual(result.details, { queued: true, reason: "scheduled-after-settled" });
});

test("internal command reports invalid payload without reloading", async () => {
  const { commands, sentUserMessages } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  assert.ok(command);

  const events: string[] = [];
  const notifications: Array<{ message: string; level: string }> = [];
  await command.handler("not valid !!!", {
    isIdle: () => true,
    reload: async () => {
      events.push("reload");
    },
    ui: {
      notify: (message, level) => {
        notifications.push({ message, level });
      },
    },
  });

  assert.deepEqual(events, []);
  assert.deepEqual(sentUserMessages, []);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]?.message ?? "", /Invalid reload payload/);
  assert.equal(notifications[0]?.level, "error");
});

test("internal command handles invalid payload when ui is unavailable", async () => {
  const { commands } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  assert.ok(command);

  await assert.doesNotReject(async () => {
    await command.handler("not valid !!!", {
      isIdle: () => true,
      reload: async () => {
        throw new Error("reload should not run");
      },
    });
  });
});

test("internal command reloads and session_start(reload) sends the continuation", async () => {
  const { commands, sentUserMessages, handlers } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  const sessionStart = handlers.get("session_start")?.[0] as SessionStartHandler | undefined;
  assert.ok(command);
  assert.ok(sessionStart);

  const events: string[] = [];
  const payload = encodeReloadPayload({ continuationPrompt: "continue after reload" });
  await command.handler(payload, {
    isIdle: () => true,
    reload: async () => {
      events.push("reload");
    },
  });

  assert.deepEqual(events, ["reload"]);
  assert.deepEqual(sentUserMessages, []);
  await sessionStart({ reason: "reload" }, {});
  assert.deepEqual(sentUserMessages, [
    { content: "continue after reload", options: { deliverAs: "followUp" } },
  ]);
});

test("internal command accepts copied command text", async () => {
  const { commands } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  assert.ok(command);

  const payload = encodeReloadPayload({ continuationPrompt: "continue after reload" });
  let reloaded = false;
  await command.handler(`/pi-reload-self-run ${payload}`, {
    isIdle: () => true,
    reload: async () => {
      reloaded = true;
    },
  });

  assert.equal(reloaded, true);
});

test("command discards the continuation and notifies when reload rejects (C1)", async () => {
  const { commands, sentUserMessages, handlers } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  const sessionStart = handlers.get("session_start")?.[0] as SessionStartHandler | undefined;
  assert.ok(command);
  assert.ok(sessionStart);

  const notifications: Array<{ message: string; level: string }> = [];
  await assert.doesNotReject(async () => {
    await command.handler(encodeReloadPayload({ continuationPrompt: "continue" }), {
      isIdle: () => true,
      reload: async () => {
        throw new Error("settings reload failed");
      },
      ui: { notify: (message, level) => notifications.push({ message, level }) },
    });
  });

  // The continuation must never survive a failed reload: the slot is cleared
  // and even a later session_start(reload) delivers nothing.
  assert.equal((globalThis as Record<string, unknown>)[CONTINUATION_SLOT], undefined);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.level, "error");
  assert.match(notifications[0]?.message ?? "", /reload failed — continuation discarded/);
  await sessionStart({ reason: "reload" }, {});
  assert.deepEqual(sentUserMessages, []);
});

test("session_start(fork) warns and clears a pending reload command (C2a)", async () => {
  const { tools, handlers } = await loadExtension();
  const sessionStart = handlers.get("session_start")?.[0] as SessionStartHandler | undefined;
  assert.ok(sessionStart);
  await tools.get("pi_extension_dev_reload_self")?.execute("tool-1", {
    continuation_prompt: "continue",
    confirm_state_loss: true,
  });

  const notifications: Array<{ message: string; level: string }> = [];
  await sessionStart({ reason: "fork" }, {
    ui: { notify: (message, level) => notifications.push({ message, level }) },
  });

  assert.equal((globalThis as Record<string, unknown>)[PENDING_SLOT], undefined);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.level, "warning");
  assert.match(notifications[0]?.message ?? "", /pending reload abandoned \(reason: fork\)/);
});

test("settled handler re-stores then caps a synchronously-throwing sendUserMessage (C2c)", async () => {
  const { tools, sentUserMessages, handlers } = await loadExtension(() => {
    throw new Error("Extension runtime stale after session replacement");
  });
  const settled = handlers.get("agent_settled")?.[0] as SettledHandler | undefined;
  assert.ok(settled);
  await tools.get("pi_extension_dev_reload_self")?.execute("tool-1", {
    continuation_prompt: "continue",
    confirm_state_loss: true,
  });

  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = {
    isIdle: () => true,
    ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
  };

  // The fake records the message before the send throws; only the slot re-store
  // and the notifications prove the dispatch failed. First 3 failures: the
  // command is re-stored in command shape and a warning is emitted.
  for (let i = 0; i < 3; i++) {
    await settled({}, ctx);
    const reStored = (globalThis as Record<string, unknown>)[PENDING_SLOT];
    assert.match(String(reStored), /^\/pi-reload-self-run [A-Za-z0-9_-]+$/);
  }
  assert.equal(notifications.filter((n) => n.level === "warning").length, 3);
  assert.equal(notifications.filter((n) => n.level === "error").length, 0);

  // 4th failure: cap reached — the pending command is discarded with an error.
  await settled({}, ctx);
  assert.equal((globalThis as Record<string, unknown>)[PENDING_SLOT], undefined);
  assert.equal(notifications.filter((n) => n.level === "error").length, 1);

  // 5th settle: nothing left to dispatch.
  await settled({}, ctx);
  assert.equal(sentUserMessages.length, 4);
});

test("session_start(non-reload) never delivers a stored continuation (C3)", async () => {
  const { sentUserMessages, handlers } = await loadExtension();
  const sessionStart = handlers.get("session_start")?.[0] as SessionStartHandler | undefined;
  assert.ok(sessionStart);

  for (const reason of ["startup", "new", "resume", "fork"]) {
    (globalThis as Record<string, unknown>)[CONTINUATION_SLOT] = `STALE-CONTINUATION-${reason}`;
    const notifications: Array<{ message: string; level: string }> = [];
    await sessionStart({ reason }, {
      ui: { notify: (message, level) => notifications.push({ message, level }) },
    });

    assert.deepEqual(sentUserMessages, []);
    assert.equal((globalThis as Record<string, unknown>)[CONTINUATION_SLOT], undefined);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.level, "warning");
  }

  // Only a session_start caused by our own reload delivers the continuation.
  (globalThis as Record<string, unknown>)[CONTINUATION_SLOT] = "continue after reload";
  await sessionStart({ reason: "reload" }, {});
  assert.deepEqual(sentUserMessages, [
    { content: "continue after reload", options: { deliverAs: "followUp" } },
  ]);
});

test("idle-guard refusal re-queues the command and retries at the next settle (N1)", async () => {
  const { commands, tools, sentUserMessages, handlers } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  const settled = handlers.get("agent_settled")?.[0] as SettledHandler | undefined;
  assert.ok(command);
  assert.ok(settled);
  await tools.get("pi_extension_dev_reload_self")?.execute("tool-1", {
    continuation_prompt: "continue",
    confirm_state_loss: true,
  });

  // Settle dispatches; the idle guard refuses. The handler receives the real
  // runtime args shape (bare post-space token), not the full command text.
  await settled({}, { isIdle: () => true });
  assert.equal(sentUserMessages.length, 1);
  const notifications: Array<{ message: string; level: string }> = [];
  let reloaded = false;
  await command.handler(realRuntimeArgs(sentUserMessages[0].content), {
    isIdle: () => false,
    reload: async () => {
      reloaded = true;
    },
    ui: { notify: (message, level) => notifications.push({ message, level }) },
  });
  assert.equal(reloaded, false);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0]?.level, "warning");

  // The re-queued value is command-shaped: a bare token would fail the real
  // dispatch gate `text.startsWith("/")` and never run again.
  const reStored = (globalThis as Record<string, unknown>)[PENDING_SLOT];
  assert.match(String(reStored), /^\/pi-reload-self-run [A-Za-z0-9_-]+$/);

  // Next idle settle dispatches exactly once, still command-shaped.
  await settled({}, { isIdle: () => true });
  assert.equal(sentUserMessages.length, 2);
  assert.match(sentUserMessages[1].content, /^\/pi-reload-self-run [A-Za-z0-9_-]+$/);
});

test("idle guard gives up after 3 refusals in the real dispatch/refusal cycle (N1 cap)", async () => {
  const { commands, tools, sentUserMessages, handlers } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  const settled = handlers.get("agent_settled")?.[0] as SettledHandler | undefined;
  assert.ok(command);
  assert.ok(settled);
  await tools.get("pi_extension_dev_reload_self")?.execute("tool-1", {
    continuation_prompt: "continue",
    confirm_state_loss: true,
  });

  const notifications: Array<{ message: string; level: string }> = [];
  let reloaded = false;
  const ctx = {
    isIdle: () => false,
    reload: async () => {
      reloaded = true;
    },
    ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
  };

  // 3 full [settle → dispatch → refusal] cycles: the counter climbs (it is
  // not reset at dispatch) and the command is re-queued each time.
  for (let i = 0; i < 3; i++) {
    await settled({}, { isIdle: () => true });
    await command.handler(realRuntimeArgs(sentUserMessages[sentUserMessages.length - 1].content), ctx);
    assert.notEqual((globalThis as Record<string, unknown>)[PENDING_SLOT], undefined);
  }
  assert.equal(notifications.filter((n) => n.level === "warning").length, 3);
  assert.equal(notifications.filter((n) => n.level === "error").length, 0);

  // 4th cycle: dispatch, then refusal hits the cap — discard with an error,
  // and a further settle dispatches nothing.
  await settled({}, { isIdle: () => true });
  assert.equal(sentUserMessages.length, 4);
  await command.handler(realRuntimeArgs(sentUserMessages[3].content), ctx);
  assert.equal(reloaded, false);
  assert.equal((globalThis as Record<string, unknown>)[PENDING_SLOT], undefined);
  assert.equal(notifications.filter((n) => n.level === "error").length, 1);

  await settled({}, { isIdle: () => true });
  assert.equal(sentUserMessages.length, 4);
});

test("dropping a non-empty pending slot resets both attempt counters (A1)", async () => {
  const { commands, handlers } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  const settled = handlers.get("agent_settled")?.[0] as SettledHandler | undefined;
  const sessionStart = handlers.get("session_start")?.[0] as SessionStartHandler | undefined;
  assert.ok(command);
  assert.ok(settled);
  assert.ok(sessionStart);

  // Stale counters from an abandoned earlier cycle, plus a pending command
  // written without going through the tool (the tool would reset them).
  (globalThis as Record<string, unknown>).__piReloadSelfRetryCount = 3;
  (globalThis as Record<string, unknown>).__piReloadSelfSendRetries = 2;
  const token = encodeReloadPayload({ continuationPrompt: "continue" });
  const plantedCommand = `/${COMMAND_NAME} ${token}`;
  assert.equal(storePendingReloadCommand(plantedCommand), true);

  // A non-empty drop at session_start resets both counters.
  await sessionStart({ reason: "fork" }, {});
  assert.equal((globalThis as Record<string, unknown>)[PENDING_SLOT], undefined);
  assert.equal(refusalCount(), 0);
  assert.equal(sendFailureCount(), 0);

  // A later command gets the full budget: its first refusal counts as 1/3,
  // not as an immediate discard.
  assert.equal(storePendingReloadCommand(plantedCommand), true);
  const notifications: Array<{ message: string; level: string }> = [];
  await settled({}, { isIdle: () => true });
  await command.handler(realRuntimeArgs(plantedCommand), {
    isIdle: () => false,
    reload: async () => {},
    ui: { notify: (message, level) => notifications.push({ message, level }) },
  });
  assert.equal(refusalCount(), 1);
  assert.equal(notifications.filter((n) => n.level === "warning").length, 1);
  assert.equal(notifications.filter((n) => n.level === "error").length, 0);
  assert.notEqual((globalThis as Record<string, unknown>)[PENDING_SLOT], undefined);
});

test("a failed re-store does not charge the occupying command's refusal budget (A2)", async () => {
  const { commands, tools, sentUserMessages, handlers } = await loadExtension();
  const command = commands.get("pi-reload-self-run");
  const settled = handlers.get("agent_settled")?.[0] as SettledHandler | undefined;
  const tool = tools.get("pi_extension_dev_reload_self");
  assert.ok(command);
  assert.ok(settled);
  assert.ok(tool);

  // Queue A, dispatch it, then queue B into the now-free slot before A's
  // handler runs its idle-guard refusal.
  await tool.execute("tool-1", { continuation_prompt: "A", confirm_state_loss: true });
  await settled({}, { isIdle: () => true });
  const commandA = sentUserMessages[0].content;
  const queueB = await tool.execute("tool-2", { continuation_prompt: "B", confirm_state_loss: true });
  assert.deepEqual(queueB.details, { queued: true, reason: "scheduled-after-settled" });

  const notifications: Array<{ message: string; level: string }> = [];
  let reloaded = false;
  const busyCtx = {
    isIdle: () => false,
    reload: async () => {
      reloaded = true;
    },
    ui: { notify: (message: string, level: string) => notifications.push({ message, level }) },
  };

  // A's refusal cannot re-store (B occupies the slot): distinct warning, and
  // B's counter is not charged.
  await command.handler(realRuntimeArgs(commandA), busyCtx);
  assert.match(notifications[0]?.message ?? "", /another reload command is already queued/);
  assert.equal(refusalCount(), 0);
  assert.equal(reloaded, false);

  // B is dispatched next; its first refusal counts as 1, not 2.
  await settled({}, { isIdle: () => true });
  assert.equal(sentUserMessages.length, 2);
  await command.handler(realRuntimeArgs(sentUserMessages[1].content), busyCtx);
  assert.equal(refusalCount(), 1);
  assert.equal(notifications.filter((n) => n.level === "warning").length, 2);
  assert.equal(notifications.filter((n) => n.level === "error").length, 0);
  assert.notEqual((globalThis as Record<string, unknown>)[PENDING_SLOT], undefined);
});

test("diagnostic logging is opt-in, rotates, and never logs prompt content", async () => {
  const savedEnv = process.env.PI_RELOAD_SELF_LOG;
  delete process.env.PI_RELOAD_SELF_LOG;
  for (const path of [LOG_FILE, `${LOG_FILE}.1`]) {
    if (existsSync(path)) rmSync(path);
  }

  try {
    // OFF by default: nothing is written.
    log("must not appear");
    assert.equal(existsSync(LOG_FILE), false);

    // Enabled via any non-empty PI_RELOAD_SELF_LOG value.
    process.env.PI_RELOAD_SELF_LOG = "1";
    log("hello-reload-self");
    assert.equal(readFileSync(LOG_FILE, "utf8").includes("hello-reload-self"), true);

    // Rotation: a file past 1 MB is renamed to .1 before appending.
    writeFileSync(LOG_FILE, "x".repeat(1_000_001));
    log("after-rotation");
    assert.equal(existsSync(`${LOG_FILE}.1`), true);
    assert.equal(readFileSync(LOG_FILE, "utf8").includes("after-rotation"), true);

    // The full reload flow logs events but never the continuation content.
    rmSync(LOG_FILE);
    const { commands, handlers } = await loadExtension();
    const command = commands.get("pi-reload-self-run");
    const sessionStart = handlers.get("session_start")?.[0] as SessionStartHandler | undefined;
    assert.ok(command);
    assert.ok(sessionStart);
    await command.handler(encodeReloadPayload({ continuationPrompt: "SECRET-CONTINUATION-007" }), {
      isIdle: () => true,
      reload: async () => {},
    });
    await sessionStart({ reason: "reload" }, {});
    const logText = readFileSync(LOG_FILE, "utf8");
    assert.equal(logText.includes("SECRET-CONTINUATION-007"), false);
    assert.match(logText, /continuation delivered \(23 chars\)/);
  } finally {
    if (savedEnv === undefined) delete process.env.PI_RELOAD_SELF_LOG;
    else process.env.PI_RELOAD_SELF_LOG = savedEnv;
    for (const path of [LOG_FILE, `${LOG_FILE}.1`]) {
      if (existsSync(path)) rmSync(path);
    }
  }
});
