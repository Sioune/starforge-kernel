export const DEFAULT_BGM_VOLUME_DB = -15;

export function clampBgmVolumeDb(value: number): number {
  if (!Number.isFinite(value)) throw new Error('BGM 音量必须为有效数字');
  return Math.max(-40, Math.min(0, value));
}
