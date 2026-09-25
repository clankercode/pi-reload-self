import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { log } from "./log.ts";
import {
  decodeReloadPayload,
  encodeReloadPayload,
  extractReloadPayloadToken,
  validateContinuationPrompt,
} from "./payload.ts";
import {
  clearPendingReloadCommand,
  IDLE_GUARD_MAX_RETRIES,
  refusalCount,
  resetAttemptCounters,
  SEND_MAX_RETRIES,
  sendFailureCount,
  setRefusalCount,
  setSendFailureCount,
  storeContinuationPrompt,
  storePendingReloadCommand,
  takeContinuationPrompt,
  takePendingReloadCommand,
} from "./runtime-reload.ts";

const COMMAND_NAME = "pi-reload-self-run";
const TOOL_NAME = "pi_extension_dev_reload_self";

/**
 * The extension binding of `sendUserMessage` returns `undefined` on Pi 0.87.1
 * (the internal wrapper swallows async errors, agent-session.js:2406), so a
 * bare `.catch` on the result would crash. `Promise.resolve` keeps this
 * working if a future Pi returns a real promise; a synchronous throw from the
 * binding still propagates to the caller (handled at the dispatch site).
 */
function sendFollowUp(
  pi: ExtensionAPI,
  content: string,
  options: { deliverAs: "followUp"; expandPromptTemplates?: boolean },
): void {
  void Promise.resolve(pi.sendUserMessage(content, options)).catch((error: unknown) => {
    log(`sendUserMessage: async failure swallowed by runtime binding — ${String(error instanceof Error ? error.message : error)}`);
  });
}

export default async function reloadSelfExtension(pi: ExtensionAPI): Promise<void> {
  pi.on("session_start", async (event, ctx) => {
    const reason = String((event as { reason?: string }).reason);

    // A pending command belongs to the run that created it. Any session_start
    // means that run will never settle in this session: the reload is
    // abandoned. Warn (C2a) instead of dropping silently.
    const droppedPending = clearPendingReloadCommand();
    if (droppedPending) {
      log(`session_start(${reason}): pending reload abandoned (${droppedPending.length} chars)`);
      ctx.ui?.notify(`pi-reload-self: pending reload abandoned (reason: ${reason})`, "warning");
    }

    // Deliver the stored continuation only when this session_start was caused
    // by our own reload. Any other reason means the session changed on its
    // own; a continuation surviving here (e.g. from a failed reload) must
    // never be injected into a fresh or foreign session (C3).
    if (reason !== "reload") {
      const residual = takeContinuationPrompt();
      if (residual !== undefined) {
        log(`session_start(${reason}): stale continuation discarded (${residual.length} chars)`);
        ctx.ui?.notify("pi-reload-self: stale continuation discarded (session changed)", "warning");
      }
      return;
    }

    const continuationPrompt = takeContinuationPrompt();
    if (continuationPrompt) {
      log(`session_start(${reason}): continuation delivered (${continuationPrompt.length} chars)`);
      sendFollowUp(pi, continuationPrompt, { deliverAs: "followUp" });
    }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (!ctx.isIdle()) return;

    const command = takePendingReloadCommand();
    if (!command) return;

    // This is intentionally sent only from agent_settled. Pi expands and
    // dispatches slash commands before queueing messages, so sending from the
    // tool would invoke ctx.reload() while that tool's run is still active.
    log("agent_settled: dispatching queued reload command");
    try {
      sendFollowUp(pi, command, { deliverAs: "followUp", expandPromptTemplates: true });
      // Do NOT reset the refusal/send counters here: every idle-guard refusal
      // is preceded by a dispatch, so resetting at dispatch would make both
      // caps unreachable (unbounded retries). They reset only on a fresh tool
      // queue.
    } catch (error) {
      // C2c: the binding threw synchronously (e.g. stale runtime after a
      // session replacement). The command was already consumed from the slot,
      // so re-store it — reconstructed as the full `/<name> <token>` text the
      // slot always holds — and let the next agent_settled retry. The retry
      // count is per queued command and capped: a permanently broken binding
      // must not retry and warn at every settle forever.
      const sendFailures = sendFailureCount() + 1;
      setSendFailureCount(sendFailures);
      if (sendFailures > SEND_MAX_RETRIES) {
        takePendingReloadCommand();
        log(`agent_settled: synchronous send failure ${sendFailures} — pending command discarded`);
        ctx.ui?.notify("pi-reload-self: reload abandoned after repeated send failures — queue it again with the tool", "error");
        return;
      }
      storePendingReloadCommand(command);
      log(`agent_settled: synchronous send failure — command re-stored (${sendFailures}/${SEND_MAX_RETRIES})`);
      ctx.ui?.notify("pi-reload-self: failed to send the reload command — retrying at the next settle", "warning");
    }
  });

  pi.registerCommand(COMMAND_NAME, {
    description: "Internal command used by pi_extension_dev_reload_self to reload Pi and continue",
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      let continuationPrompt: string;
      let token: string;

      try {
        token = extractReloadPayloadToken(args, COMMAND_NAME);
        continuationPrompt = decodeReloadPayload(token).continuationPrompt;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        ctx.ui?.notify(`pi-reload-self: ${message}`, "error");
        return;
      }

      if (!ctx.isIdle()) {
        // The command was already consumed from the pending slot by
        // agent_settled. Re-queue the reconstructed command for the next
        // settle instead of dropping it — but only if the slot is free. On the
        // real runtime the handler receives only the post-space token
        // (`args = text.slice(spaceIndex + 1)`, _tryExecuteExtensionCommand,
        // agent-session.js:1336-1348), so re-storing `args` would leave a bare
        // token that fails the dispatch gate `text.startsWith("/")`
        // (agent-session.js:1218) and would be sent to the model as chat text.
        // The decoded token round-trips both the bare-token shape and the full
        // copied command text.
        const restored = `/${COMMAND_NAME} ${token}`;
        if (!storePendingReloadCommand(restored)) {
          // The slot was occupied by another command queued between dispatch
          // and this refusal. That command keeps its own counter budget; this
          // one is abandoned, with a distinct warning.
          log("command: idle guard refused — re-store rejected (slot occupied by another command)");
          ctx.ui?.notify("pi-reload-self: another reload command is already queued — this one is abandoned", "warning");
          return;
        }
        // Count the refusal only after a successful re-store so a failed
        // re-store never charges the occupying command's budget (A2). The
        // counter is per queued command and resets only on a fresh tool queue
        // — never at dispatch, where a reset would make the cap unreachable
        // because every refusal is preceded by a dispatch.
        const refusals = refusalCount() + 1;
        setRefusalCount(refusals);
        if (refusals > IDLE_GUARD_MAX_RETRIES) {
          takePendingReloadCommand();
          log(`command: agent not idle — refusal ${refusals}, pending command discarded`);
          ctx.ui?.notify("pi-reload-self: reload abandoned after repeated idle-guard refusals", "error");
          return;
        }
        log(`command: agent not idle — refusal ${refusals}/${IDLE_GUARD_MAX_RETRIES}, command re-queued`);
        ctx.ui?.notify("pi-reload-self: wait for the current response to finish before reloading — retrying at the next settle", "warning");
        return;
      }

      storeContinuationPrompt(continuationPrompt);
      log("command: reloading");
      try {
        await ctx.reload();
      } catch (error) {
        // C1: reload() emits session_start only after the new runtime built
        // successfully (agent-session.js:2603-2627), so a failed reload leaves
        // the continuation orphaned in globalThis. The next session_start of
        // any reason would then inject our prompt into an unrelated session.
        // Discard it now — it must never survive a failed reload.
        takeContinuationPrompt();
        log(`command: reload failed — continuation discarded — ${String(error instanceof Error ? (error.stack ?? error.message) : error)}`);
        ctx.ui?.notify("pi-reload-self: reload failed — continuation discarded, nothing will be sent", "error");
      }
      return;
    },
  });

  pi.registerTool({
    name: TOOL_NAME,
    label: "Reload Pi and Continue",
    description:
      "Reload Pi extensions, skills, prompts, and themes, then continue with a provided prompt. WARNING: reload may reset extension/module in-memory state, hot-loaded resources, and other extension-maintained runtime state. Only call this when the user requested a reload or extension development changes require it. Requires confirm_state_loss: true.",
    promptSnippet:
      "Reload Pi extensions/resources and continue afterward; requires explicit state-loss confirmation.",
    promptGuidelines: [
      "Use pi_extension_dev_reload_self only when the user explicitly asks to reload Pi or when extension development changes need to be reloaded.",
      "Before calling pi_extension_dev_reload_self, set confirm_state_loss to true only if you accept that reload may reset extension/module in-memory state and extension-maintained runtime state.",
    ],
    parameters: Type.Object({
      continuation_prompt: Type.String({
        description: "Non-empty prompt to send to the agent after Pi reloads.",
      }),
      confirm_state_loss: Type.Boolean({
        description:
          "Must be true. Confirms acceptance that reload can reset extension/module in-memory state and extension-maintained runtime state.",
      }),
    }),
    async execute(_toolCallId, params) {
      if (!params.confirm_state_loss) {
        return {
          content: [
            {
              type: "text",
              text:
                "Reload not queued. pi_extension_dev_reload_self requires confirm_state_loss: true because reload may reset extension/module in-memory state and extension-maintained runtime state.",
            },
          ],
          details: { queued: false, reason: "missing-confirmation" },
        };
      }

      const continuationPrompt = validateContinuationPrompt(params.continuation_prompt);
      const payload = encodeReloadPayload({ continuationPrompt });
      const command = `/${COMMAND_NAME} ${payload}`;

      if (!storePendingReloadCommand(command)) {
        log("tool: reload command rejected (another command is already queued)");
        return {
          content: [
            {
              type: "text",
              text: "Reload already queued; the existing continuation will run after Pi settles.",
            },
          ],
          details: { queued: false, reason: "already-queued" },
        };
      }

      // A fresh queue starts a new per-command budget for both caps.
      resetAttemptCounters();
      log("tool: reload command queued, waiting for agent_settled");
      return {
        content: [
          {
            type: "text",
            text:
              "Pi reload is scheduled for the agent_settled event. The encoded command will then dispatch and the provided continuation prompt will be sent by the reloaded extension runtime.",
          },
        ],
        details: { queued: true, reason: "scheduled-after-settled" },
      };
    },
  });
}
