import { clampHubNotes } from '../../hub/hub-model';

// One write rule for every writer of orbit_state (/api/state PUT and the MCP tools).
export const MAX_STATE_BYTES = 512 * 1024;

/** The JSON to store, or null when it is over the size limit. Hub notes are clamped first. */
export function serializeState(state: unknown): string | null {
  const stateJson = JSON.stringify(clampHubNotes(state));
  return new TextEncoder().encode(stateJson).byteLength > MAX_STATE_BYTES ? null : stateJson;
}
