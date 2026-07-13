/**
 * In-memory audit log for action tools (`clear_dtcs`, `send_command`).
 *
 * Backend-agnostic: every action the server executes is recorded here so it
 * can be inspected. In production this should write to a durable, tamper-
 * evident store rather than process memory.
 */

export interface CommandLogEntry {
  vin: string;
  command: string;
  at: string;
  status: "accepted" | "rejected";
  detail: string;
}

const COMMAND_LOG: CommandLogEntry[] = [];

export function logCommand(entry: CommandLogEntry): void {
  COMMAND_LOG.push(entry);
}

export function getCommandLog(vin?: string): CommandLogEntry[] {
  return vin ? COMMAND_LOG.filter((c) => c.vin === vin) : [...COMMAND_LOG];
}
