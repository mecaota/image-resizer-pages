import { DurableObject } from "cloudflare:workers";
import { DEFAULT_DAILY_IMAGES, DEFAULT_DAILY_REQUESTS, dailyLimit } from "./policy";

// Name of the single Limiter instance shared by every request.
export const LIMITER_NAME = "global";
export const CLIENT_LIMIT = 10;
export const WINDOW_MS = 3_600_000;
const DAY_MS = 86_400_000;

// `until` is the epoch ms before which every further try is refused too.
export type Admission = { ok: true } | { ok: false; reason: "rate_limited" | "daily_limit"; until: number };

// Counts requests per client and per UTC day (the free quotas reset at 00:00 UTC).
// Nothing is awaited between reading and writing, so concurrent requests cannot slip past a limit.
export class Limiter extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // One row per client: written once per request, where a row per request would need an index and a delete.
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS clients (client TEXT PRIMARY KEY, times TEXT NOT NULL, last INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS days (day INTEGER PRIMARY KEY, requests INTEGER NOT NULL, images INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS images (hash TEXT PRIMARY KEY, day INTEGER NOT NULL) WITHOUT ROWID;
    `);
  }

  // Counts a request. A refused one writes nothing.
  async admit(client: string): Promise<Admission> {
    const { sql } = this.ctx.storage;
    const now = Date.now();
    const day = Math.floor(now / DAY_MS);
    const [row] = sql.exec<{ times: string }>("SELECT times FROM clients WHERE client = ?", client).toArray();
    const times = (row === undefined ? [] : (JSON.parse(row.times) as number[])).filter((time) => time > now - WINDOW_MS);
    if (times.length >= CLIENT_LIMIT) return { ok: false, reason: "rate_limited", until: times[0]! + WINDOW_MS };
    if (this.usage(day).requests >= dailyLimit(this.env.DAILY_REQUEST_LIMIT, DEFAULT_DAILY_REQUESTS)) {
      return { ok: false, reason: "daily_limit", until: (day + 1) * DAY_MS };
    }
    times.push(now);
    this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT OR REPLACE INTO clients (client, times, last) VALUES (?, ?, ?)", client, JSON.stringify(times), now);
      sql.exec("INSERT INTO days VALUES (?, 1, 0) ON CONFLICT (day) DO UPDATE SET requests = requests + 1", day);
    });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + WINDOW_MS);
    return { ok: true };
  }

  // Counts an image URL, once a day however often it comes: everyone in a VRChat room asks for the same one.
  async claimImage(hash: string): Promise<Admission> {
    const { sql } = this.ctx.storage;
    const day = Math.floor(Date.now() / DAY_MS);
    if (sql.exec("SELECT 1 FROM images WHERE hash = ? AND day = ?", hash, day).toArray().length > 0) return { ok: true };
    if (this.usage(day).images >= dailyLimit(this.env.DAILY_IMAGE_LIMIT, DEFAULT_DAILY_IMAGES)) {
      return { ok: false, reason: "daily_limit", until: (day + 1) * DAY_MS };
    }
    this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT OR REPLACE INTO images (hash, day) VALUES (?, ?)", hash, day);
      sql.exec("INSERT INTO days VALUES (?, 0, 1) ON CONFLICT (day) DO UPDATE SET images = images + 1", day);
    });
    return { ok: true };
  }

  // Deletes expired records, until none are left. Hourly, as scanning the tables on each request would use up rows read.
  override async alarm(): Promise<void> {
    const { sql } = this.ctx.storage;
    const now = Date.now();
    const day = Math.floor(now / DAY_MS);
    sql.exec("DELETE FROM clients WHERE last <= ?", now - WINDOW_MS);
    sql.exec("DELETE FROM images WHERE day < ?", day);
    sql.exec("DELETE FROM days WHERE day < ?", day);
    const left = sql.exec("SELECT 1 FROM clients UNION ALL SELECT 1 FROM days LIMIT 1").toArray().length > 0;
    if (left) await this.ctx.storage.setAlarm(now + WINDOW_MS);
  }

  private usage(day: number): { requests: number; images: number } {
    return this.ctx.storage.sql.exec<{ requests: number; images: number }>("SELECT requests, images FROM days WHERE day = ?", day).toArray()[0] ?? { requests: 0, images: 0 };
  }
}
