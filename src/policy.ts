export const DEFAULT_DAILY_IMAGES = 160;
export const DEFAULT_DAILY_REQUESTS = 2_000;

// A whole number of 0 or more, also if `vars` holds it as a number; anything else is the fallback.
export function dailyLimit(value: unknown, fallback: number): number {
  return /^\d+$/.test(String(value).trim()) ? Number(value) : fallback;
}
