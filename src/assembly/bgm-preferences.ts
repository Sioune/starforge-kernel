import { fromJson, get, nowIso, run, toJson } from '../db.ts';
import { clampBgmVolumeDb, DEFAULT_BGM_VOLUME_DB } from '../shared/bgm-volume.ts';

const SETTINGS_KEY = 'assembly_bgm_volume_v1';

/** One durable default shared by manual and automatic assembly creation. */
export function defaultBgmVolumeDb(): number {
  const saved = get<{ value_json: string }>('SELECT value_json FROM app_settings WHERE key=?', SETTINGS_KEY);
  const value = fromJson<{ volumeDb?: number } | null>(saved?.value_json, null)?.volumeDb;
  return typeof value === 'number' && Number.isFinite(value) ? clampBgmVolumeDb(value) : DEFAULT_BGM_VOLUME_DB;
}

/** Call only after the current assembly's edit has been accepted. */
export function rememberBgmVolumeDb(value: number): void {
  run(`INSERT INTO app_settings (key,value_json,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`,
  SETTINGS_KEY, toJson({ volumeDb: clampBgmVolumeDb(value) }), nowIso());
}
