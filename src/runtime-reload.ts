const CONTINUATION_SLOT = "__piReloadSelfContinuationPrompt";
const PENDING_COMMAND_SLOT = "__piReloadSelfPendingCommand";
// Idle-guard refusal counter (per queued command). Named outside the
// continuation/pending patterns on purpose: it is runtime bookkeeping, not
// cross-version state.
const RETRY_COUNT_SLOT = "__piReloadSelfRetryCount";
// Synchronous send failure counter (per queued command, capped).
const SEND_RETRY_COUNT_SLOT = "__piReloadSelfSendRetries";

/** Refusals tolerated before a queued reload command is abandoned. */
export const IDLE_GUARD_MAX_RETRIES = 3;
/** Synchronous send failures tolerated before the pending command is discarded. */
export const SEND_MAX_RETRIES = 3;

interface ReloadSelfGlobalState {
  [CONTINUATION_SLOT]?: string;
  [PENDING_COMMAND_SLOT]?: string;
  [RETRY_COUNT_SLOT]?: number;
  [SEND_RETRY_COUNT_SLOT]?: number;
}

function globalState(): ReloadSelfGlobalState {
  return globalThis as ReloadSelfGlobalState;
}

export function storeContinuationPrompt(prompt: string): void {
  globalState()[CONTINUATION_SLOT] = prompt;
}

export function takeContinuationPrompt(): string | undefined {
  const state = globalState();
  const prompt = state[CONTINUATION_SLOT];
  delete state[CONTINUATION_SLOT];
  return prompt;
}

/** Store one encoded command until the current agent run has settled. */
export function storePendingReloadCommand(command: string): boolean {
  const state = globalState();
  if (state[PENDING_COMMAND_SLOT]) return false;
  state[PENDING_COMMAND_SLOT] = command;
  return true;
}

export function takePendingReloadCommand(): string | undefined {
  const state = globalState();
  const command = state[PENDING_COMMAND_SLOT];
  delete state[PENDING_COMMAND_SLOT];
  return command;
}

/**
 * Drop a command that cannot belong to a newly started/reloaded session.
 * Returns the dropped command so the caller can warn instead of dropping
 * silently. Dropping a non-empty slot also resets both attempt counters (A1):
 * they count per queued command, and a stale counter must not shorten the
 * budget of a later command.
 */
export function clearPendingReloadCommand(): string | undefined {
  const dropped = takePendingReloadCommand();
  if (dropped !== undefined) {
    resetAttemptCounters();
  }
  return dropped;
}

export function refusalCount(): number {
  const value = globalState()[RETRY_COUNT_SLOT];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function setRefusalCount(count: number): void {
  globalState()[RETRY_COUNT_SLOT] = count;
}

export function sendFailureCount(): number {
  const value = globalState()[SEND_RETRY_COUNT_SLOT];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function setSendFailureCount(count: number): void {
  globalState()[SEND_RETRY_COUNT_SLOT] = count;
}

/** Fresh tool queue: both attempt counters start at zero for the new command. */
export function resetAttemptCounters(): void {
  globalState()[RETRY_COUNT_SLOT] = 0;
  globalState()[SEND_RETRY_COUNT_SLOT] = 0;
}
