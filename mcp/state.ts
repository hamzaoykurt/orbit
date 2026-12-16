import { STATE_SELECT_SQL, WORKSPACE_ID, type StateRow } from '../app/api/state/query';
import { serializeState } from '../app/api/state/serialize';
import { ToolError, type Json } from './tools/types';

// The same single workspace row the apps sync through /api/state. Writes use the same optimistic
// revision check as PUT /api/state, so an app holding an older revision gets a 409 and merges.
const RETRIES = 3;

export async function readState(db: D1Database): Promise<{ state: Json; revision: number }> {
  const row = await db.prepare(STATE_SELECT_SQL).bind(WORKSPACE_ID).first<StateRow>();
  if (!row) return { state: {}, revision: 0 };
  const parsed: unknown = JSON.parse(row.state_json);
  return { state: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Json : {}, revision: row.revision };
}

export type Change = { text: string; write?: boolean };

/**
 * Reads the workspace, lets [change] edit a private copy, and stores it only if nobody wrote in
 * between (revision compare-and-set). On a conflict it starts over from the newer row, up to 3 more times.
 */
export async function mutateState(db: D1Database, change: (draft: Json) => Change): Promise<string> {
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    const { state, revision } = await readState(db);
    const result = change(state);
    if (result.write === false) return result.text;
    const stateJson = serializeState(state);
    if (stateJson === null) throw new ToolError('Orbit verisi izin verilen boyutu (512 KB) aşacağı için kaydedilmedi.');
    const saved = revision === 0
      ? await db.prepare(`INSERT INTO orbit_state (workspace_id, state_json, revision, updated_at)
          VALUES (?, ?, 1, CURRENT_TIMESTAMP) ON CONFLICT(workspace_id) DO NOTHING RETURNING revision`).bind(WORKSPACE_ID, stateJson).first()
      : await db.prepare(`UPDATE orbit_state SET state_json = ?, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
          WHERE workspace_id = ? AND revision = ? RETURNING revision`).bind(stateJson, WORKSPACE_ID, revision).first();
    if (saved) return result.text;
  }
  throw new ToolError('Orbit şu anda başka bir cihazdan güncelleniyor; değişiklik kaydedilmedi. Biraz sonra tekrar dene.');
}
