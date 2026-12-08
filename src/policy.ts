export const DEFAULT_DAILY_IMAGES = 160;
export const DEFAULT_DAILY_REQUESTS = 2_000;

// A whole number of 0 or more; anything else is the fallback.
export function dailyLimit(value: string | undefined, fallback: number): number {
  return value !== undefined && /^\d+$/.test(value.trim()) ? Number(value) : fallback;
}
