import { reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Limiter } from "../src/limiter";

const T0 = Date.parse("2099-12-08T03:00:00Z");
const MIDNIGHT = Date.parse("2099-12-09T00:00:00Z");
const MINUTE = 60_000;
const limiter = () => env.LIMITER.getByName("global");

let now: number;
beforeEach(() => {
  now = T0;
  vi.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

// Runs with the limits changed, on the object itself.
async function withLimits<T>(limits: Partial<Env>, action: (instance: Limiter) => Promise<T>): Promise<T> {
  return runInDurableObject(limiter(), async (instance: Limiter) => {
    const holder = instance as unknown as { env: Env };
    const original = holder.env;
    holder.env = { ...original, ...limits } as Env;
    try {
      return await action(instance);
    } finally {
      holder.env = original;
    }
  });
}

const rows = (sql: string) => runInDurableObject(limiter(), (_instance, ctx) => ctx.storage.sql.exec(sql).toArray());

describe("IP ごとの制限", () => {
  it("直近60分で10回まで受け、11回目を断る。ほかの IP には影響しない", async () => {
    for (let i = 0; i < 10; i++) {
      expect(await limiter().admit("a")).toEqual({ ok: true });
      now += MINUTE;
    }
    expect(await limiter().admit("a")).toEqual({ ok: false, reason: "rate_limited", until: T0 + 60 * MINUTE });
    expect(await limiter().admit("b")).toEqual({ ok: true });
  });

  it("最初の1回から60分で1回分だけ空く", async () => {
    for (let i = 0; i < 10; i++) {
      await limiter().admit("a");
      now += MINUTE;
    }
    now = T0 + 60 * MINUTE - 1;
    expect((await limiter().admit("a")).ok).toBe(false);
    now = T0 + 60 * MINUTE;
    expect((await limiter().admit("a")).ok).toBe(true);
    expect((await limiter().admit("a")).ok).toBe(false);
  });

  it("断った要求は書き込まない", async () => {
    for (let i = 0; i < 10; i++) await limiter().admit("a");
    const before = [await rows("SELECT * FROM clients"), await rows("SELECT * FROM days")];
    now += MINUTE;
    await limiter().admit("a");
    expect([await rows("SELECT * FROM clients"), await rows("SELECT * FROM days")]).toEqual(before);
  });

  it("同時に来ても、10回しか受けない", async () => {
    const results = await Promise.all(Array.from({ length: 40 }, () => limiter().admit("a")));
    expect(results.filter(({ ok }) => ok)).toHaveLength(10);
  });
});

describe("全体の上限", () => {
  it("1日の総数に達したら、UTC の0時まで断る", async () => {
    await withLimits({ DAILY_REQUEST_LIMIT: "2" } as unknown as Partial<Env>, async (instance) => {
      expect((await instance.admit("a")).ok).toBe(true);
      expect((await instance.admit("b")).ok).toBe(true);
      expect(await instance.admit("c")).toEqual({ ok: false, reason: "daily_limit", until: MIDNIGHT });
      now = MIDNIGHT;
      expect((await instance.admit("c")).ok).toBe(true);
    });
  });

  it("総数の上限を0にすると、すべて断る", async () => {
    await withLimits({ DAILY_REQUEST_LIMIT: "0" } as unknown as Partial<Env>, async (instance) => {
      expect((await instance.admit("a")).ok).toBe(false);
    });
  });

  it("同じ日の同じ URL は1種類として数え、上限に達しても受ける", async () => {
    await withLimits({ DAILY_IMAGE_LIMIT: "2" } as unknown as Partial<Env>, async (instance) => {
      for (const hash of ["x", "x", "y", "x", "y"]) expect((await instance.claimImage(hash)).ok).toBe(true);
      expect(await instance.claimImage("z")).toEqual({ ok: false, reason: "daily_limit", until: MIDNIGHT });
      expect((await instance.claimImage("x")).ok).toBe(true);
    });
  });

  it("翌日は同じ URL も数え直す", async () => {
    await withLimits({ DAILY_IMAGE_LIMIT: "1" } as unknown as Partial<Env>, async (instance) => {
      await instance.claimImage("x");
      now = MIDNIGHT;
      expect((await instance.claimImage("x")).ok).toBe(true);
      expect((await instance.claimImage("y")).ok).toBe(false);
      expect((await instance.claimImage("x")).ok).toBe(true);
    });
  });

  it("同時に来ても、上限を超えない", async () => {
    const results = await Promise.all(Array.from({ length: 200 }, (_, i) => limiter().claimImage(`hash${i}`)));
    expect(results.filter(({ ok }) => ok)).toHaveLength(160);
  });
});

describe("期限切れの記録", () => {
  it("アラームで消し、残りがなければアラームも止める", async () => {
    await limiter().admit("a");
    expect(await runInDurableObject(limiter(), (_instance, ctx) => ctx.storage.getAlarm())).toBe(T0 + 60 * MINUTE);
    await limiter().claimImage("x");
    now += 30 * MINUTE;
    await limiter().admit("b");
    now = T0 + 60 * MINUTE;
    expect(await runDurableObjectAlarm(limiter())).toBe(true);
    expect(await rows("SELECT client FROM clients")).toEqual([{ client: "b" }]);
    expect(await rows("SELECT hash FROM images")).toEqual([{ hash: "x" }]);
    now = MIDNIGHT;
    expect(await runDurableObjectAlarm(limiter())).toBe(true);
    for (const table of ["clients", "images", "days"]) expect(await rows(`SELECT * FROM ${table}`)).toEqual([]);
    expect(await runDurableObjectAlarm(limiter())).toBe(false);
  });
});
