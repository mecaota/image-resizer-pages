import type { Admission } from "./limiter";

type Refused = Extract<Admission, { ok: false }>;

// Refusals this isolate has seen. Until they end the answer cannot change, so the Durable Object is not asked again:
// a flood of refused requests would use up its free quota, which the power relay needs.
const MAX_CLIENTS = 1_000;
const byClient = new Map<string, Refused>();
let everyone: Refused | null = null;

export function rememberRefusal(client: string, refused: Refused): void {
  if (refused.reason === "daily_limit") {
    everyone = refused;
    return;
  }
  if (byClient.size >= MAX_CLIENTS) byClient.clear();
  byClient.set(client, refused);
}

export function knownRefusal(client: string): Refused | null {
  const now = Date.now();
  const refused = byClient.get(client);
  if (refused !== undefined) {
    if (now < refused.until) return refused;
    byClient.delete(client);
  }
  return everyone !== null && now < everyone.until ? everyone : null;
}

// For tests.
export function forgetRefusals(): void {
  byClient.clear();
  everyone = null;
}
