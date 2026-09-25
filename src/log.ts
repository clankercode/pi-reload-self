import { appendFileSync, existsSync, renameSync, statSync } from "node:fs";

/**
 * Opt-in diagnostic logging, OFF by default. Enable with any non-empty
 * `PI_RELOAD_SELF_LOG` value. Writes to /tmp/pi-reload-self.log and rotates it
 * to `.1` once it exceeds 1 MB. Dependency-free (node:fs only) and never
 * throws: these are diagnostics, not control flow. Log lengths and counts
 * only — never the continuation prompt content.
 */
const LOG_FILE = "/tmp/pi-reload-self.log";
const LOG_MAX_BYTES = 1_000_000;

export function log(message: string): void {
  if (!process.env.PI_RELOAD_SELF_LOG) return;
  try {
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > LOG_MAX_BYTES) {
      renameSync(LOG_FILE, `${LOG_FILE}.1`);
    }
    appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`);
  } catch {
    // Optional diagnostics must never break the extension flow.
  }
}
