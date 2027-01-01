export function parseScoreDraft(value: string, allowThousandths = false, objectiveMax?: number): number | null {
  const normalized = value.trim();
  // 旧卡满分可能超过三位小数，允许原值，不放宽其他手输分值的精度。
  if (objectiveMax != null && Number.isFinite(objectiveMax) && normalized === String(objectiveMax)) return objectiveMax;
  if (!/^\d+(?:\.\d{1,3})?$/.test(normalized) || (!allowThousandths && /\.\d{3}$/.test(normalized))) return null;
  const score = Number(normalized);
  return Number.isFinite(score) ? score : null;
}
