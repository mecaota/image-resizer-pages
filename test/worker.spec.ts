import { createExecutionContext, reset, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BYTES } from "../src/download";
import worker from "../src/index";
import { forgetRefusals } from "../src/refused";
import { fakeImages, imagesError, jpegSize, png } from "./helpers";

const ORIGIN = "https://resize.pito.run";
let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
let logged: ReturnType<typeof vi.spyOn>;
let serial = 0;
// The local Cache API outlives a test, so each uses URLs of its own.
const freshUrl = () => `https://example.com/${Date.now()}-${serial++}.png`;

beforeEach(() => {
  upstream = vi.fn<typeof fetch>(async () => new Response(await png(30, 20)));
  vi.spyOn(globalThis, "fetch").mockImplementation((...args) => upstream(...args));
  logged = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  forgetRefusals();
  await reset();
});

async function get(url: string, { ip = "203.0.113.1", overrides = {}, headers = {} }: { ip?: string; overrides?: object; headers?: Record<string, string> } = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const request = new Request(`${ORIGIN}/?src=${url}`, { headers: { "CF-Connecting-IP": ip, ...headers } });
  const response = await worker.fetch(request as Request<unknown, IncomingRequestCfProperties>, { ...env, ...overrides } as Env, ctx);
  // Read to the end, so that the copy for the cache is complete too.
  const body = await response.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return new Response(body, response);
}

const withImages = (options: Parameters<typeof fakeImages>[0]) => ({ overrides: { IMAGES: fakeImages(options).binding } });

async function expectError(response: Response, status: number, error: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expectSafe(response);
}

function expectSafe(response: Response): void {
  expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(response.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
}

describe("変換しない要求", () => {
  it.each([
    ["GET", "/favicon.ico", 404, "not_found"],
    ["GET", "/a?src=https://example.com/a.png", 404, "not_found"],
    ["POST", "/a", 404, "not_found"],
    ["POST", "/?src=https://example.com/a.png", 405, "method_not_allowed"],
    ["HEAD", "/?src=https://example.com/a.png", 405, "method_not_allowed"],
    ["OPTIONS", "/", 405, "method_not_allowed"],
    ["GET", "/", 400, "invalid_url"],
    ["GET", "/?src=http://example.com/a.png", 400, "invalid_url"],
    ["GET", "/?src=https://power.pito.run/consumption.json", 400, "invalid_url"],
    ["GET", "/?width=10&src=https://example.com/a.png", 400, "invalid_url"],
  ])("%s %s は、Durable Object も Images も呼ばずに %d を返す", async (method, path, status, error) => {
    const touched = vi.fn();
    const testEnv = new Proxy({}, { get: (_target, name) => touched(name) }) as Env;
    const request = new Request(ORIGIN + path, { method }) as Request<unknown, IncomingRequestCfProperties>;
    const response = await worker.fetch(request, testEnv, createExecutionContext());
    expect(touched).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
    await expectError(response, status, error);
    expect(response.headers.get("Allow")).toBe(status === 405 ? "GET" : null);
  });

  it("デプロイされる Worker でも 404 を返す", async () => {
    expect((await exports.default.fetch(`${ORIGIN}/a`)).status).toBe(404);
  });
});

describe("変換", () => {
  it.each([
    [3000, 1500, 2000, 1000],
    [100, 2500, 80, 2000],
    [2000, 2000, 2000, 2000],
    [30, 20, 30, 20],
  ])("%d×%d の PNG を %d×%d の JPEG にする", async (width, height, outWidth, outHeight) => {
    const bytes = await png(width, height);
    upstream.mockImplementation(async () => new Response(bytes));
    const response = await get(freshUrl());
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/jpeg");
    expect(response.headers.has("Content-Disposition")).toBe(false);
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expectSafe(response);
    expect(jpegSize(await response.bytes())).toEqual([outWidth, outHeight]);
  });

  it("JPEG も、もとのまま返さずに変換する", async () => {
    const original = await (await get(freshUrl())).bytes();
    upstream.mockImplementation(async () => new Response(original));
    const { binding, calls } = fakeImages({ info: { format: "image/jpeg", fileSize: 1, width: 30, height: 20 }, output: "reencoded" });
    const response = await get(freshUrl(), { overrides: { IMAGES: binding } });
    expect(new TextDecoder().decode(await response.bytes())).toBe("reencoded");
    expect(calls).toEqual([
      { width: 2000, height: 2000, fit: "scale-down", background: "#ffffff" },
      { format: "image/jpeg", quality: 85, anim: false },
    ]);
  });

  it.each(["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/tiff"])("%s を受ける", async (format) => {
    expect((await get(freshUrl(), withImages({ info: { format, fileSize: 1, width: 1, height: 1 } }))).status).toBe(200);
  });

  it.each([[{ format: "image/svg+xml" }], [{ format: "image/avif", fileSize: 1, width: 1, height: 1 }], [{ format: "image/bmp", fileSize: 1, width: 1, height: 1 }]])("%j は変換せずに 415 を返す", async (info) => {
    const { binding, calls } = fakeImages({ info });
    await expectError(await get(freshUrl(), { overrides: { IMAGES: binding } }), 415, "unsupported_image");
    expect(calls).toEqual([]);
  });

  it("SVG や HTML を、Content-Type が image/png でも返さない", async () => {
    upstream.mockImplementation(async () => new Response('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"><script/></svg>', { headers: { "Content-Type": "image/png" } }));
    await expectError(await get(freshUrl()), 415, "unsupported_image");
    upstream.mockImplementation(async () => new Response("<html>", { headers: { "Content-Type": "image/png" } }));
    const response = await get(freshUrl());
    expect(response.status).not.toBe(200);
    expect(await response.text()).not.toContain("<html>");
  });

  it("50MP を超える画像は変換せずに 413 を返す", async () => {
    const limit = fakeImages({ info: { format: "image/png", fileSize: 1, width: 10_000, height: 5_000 } });
    expect((await get(freshUrl(), { overrides: { IMAGES: limit.binding } })).status).toBe(200);
    const over = fakeImages({ info: { format: "image/png", fileSize: 1, width: 10_000, height: 5_001 } });
    await expectError(await get(freshUrl(), { overrides: { IMAGES: over.binding } }), 413, "too_large");
    expect(over.calls).toEqual([]);
  });

  it.each([
    [9402, 413, "too_large"],
    [9412, 415, "unsupported_image"],
    [9413, 413, "too_large"],
    [9422, 503, "monthly_limit"],
    [9520, 415, "unsupported_image"],
    [9529, 504, "timeout"],
    [9999, 502, "convert_failed"],
  ])("Images のエラー %d は %d %s にする", async (code, status, error) => {
    await expectError(await get(freshUrl(), withImages({ output: imagesError(code) })), status, error);
    expect(logged.mock.calls).toEqual([[`images transform failed: ${code}`], [`request failed: ${error}`]]);
    logged.mockClear();
    await expectError(await get(freshUrl(), withImages({ info: imagesError(code) })), status, error);
    expect(logged.mock.calls).toEqual([[`images info failed: ${code}`], [`request failed: ${error}`]]);
  });

  it("変換結果が JPEG でなければ返さない", async () => {
    await expectError(await get(freshUrl(), withImages({ contentType: "image/svg+xml" })), 502, "convert_failed");
  });
});

it("変換結果が途中で切れたら、200 で返さない", async () => {
  const output = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(10));
      controller.error(new Error("cut"));
    },
  });
  await expectError(await get(freshUrl(), withImages({ output })), 502, "convert_failed");
  expect(logged.mock.calls).toEqual([["images transform failed: no code"], ["request failed: convert_failed"]]);
});

describe("元画像の取得", () => {
  it("利用者のヘッダーを送らず、リダイレクトを自動で追わない", async () => {
    const url = freshUrl();
    await get(url, { headers: { Cookie: "secret=1", Authorization: "Bearer x", Referer: "https://a.example/", "User-Agent": "VRChat", "X-Forwarded-For": "203.0.113.1" } });
    const [input, init] = upstream.mock.calls[0]!;
    expect(input).toBe(url);
    expect(init?.redirect).toBe("manual");
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect([...new Headers(init?.headers).keys()].sort()).toEqual(["accept", "user-agent"]);
    expect(new Headers(init?.headers).get("User-Agent")).not.toContain("VRChat");
  });

  const redirectTo = (location: string, status = 302) => new Response(null, { status, headers: { Location: location } });

  it("リダイレクトを3回まで追う（相対の Location も）", async () => {
    for (const status of [301, 307, 308]) upstream.mockImplementationOnce(async () => redirectTo("/next.png", status));
    expect((await get(freshUrl())).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(4);
    expect(upstream.mock.lastCall![0]).toBe("https://example.com/next.png");
  });

  it("4回目のリダイレクトは追わない", async () => {
    upstream.mockImplementation(async () => redirectTo("/next.png"));
    await expectError(await get(freshUrl()), 502, "fetch_failed");
    expect(upstream).toHaveBeenCalledTimes(4);
  });

  it.each(["http://example.com/", "https://127.0.0.1/", "https://[::1]/", "https://localhost/", "https://power.pito.run/", "//resize.pito.run/", "https://example.com:8443/", "https://u:p@example.com/", "https://example.com./", "data:image/png,x", "https://"])(
    "%s へのリダイレクトは追わない",
    async (location) => {
      upstream.mockImplementation(async () => redirectTo(location));
      await expectError(await get(freshUrl()), 502, "fetch_failed");
      expect(upstream).toHaveBeenCalledTimes(1);
    },
  );

  it.each([204, 206, 304, 403, 404, 500])("元サイトが %d なら 502 を返す", async (status) => {
    upstream.mockImplementation(async () => new Response(status === 204 || status === 304 ? null : "x", { status }));
    await expectError(await get(freshUrl()), 502, "fetch_failed");
  });

  it("Content-Length が20MBを超えたら、読まずに 413 を返す", async () => {
    const cancelled = vi.fn();
    upstream.mockImplementation(async () => new Response(new ReadableStream({ type: "bytes", cancel: cancelled }), { headers: { "Content-Length": String(MAX_BYTES + 1) } }));
    await expectError(await get(freshUrl()), 413, "too_large");
    expect(cancelled).toHaveBeenCalled();
  });

  it("Content-Length がなくても、20MBを超えたところで読むのをやめて 413 を返す", async () => {
    let sent = 0;
    const endless = () =>
      new ReadableStream({
        type: "bytes",
        pull(controller) {
          sent += 1_000_000;
          controller.enqueue(new Uint8Array(1_000_000));
        },
      });
    upstream.mockImplementation(async () => new Response(endless()));
    await expectError(await get(freshUrl()), 413, "too_large");
    expect(sent).toBeLessThan(MAX_BYTES + 5_000_000);
  });

  it("20MBちょうどは受け、1バイトでも超えたら 413 を返す", async () => {
    // As a stream, so that there is no Content-Length.
    const sized = (size: number) => async () => new Response(new Blob([new Uint8Array(size)]).stream());
    upstream.mockImplementation(sized(MAX_BYTES));
    expect((await get(freshUrl(), withImages({}))).status).toBe(200);
    upstream.mockImplementation(sized(MAX_BYTES + 1));
    await expectError(await get(freshUrl(), withImages({})), 413, "too_large");
  });

  it.each(["接続", "本文", "変換", "変換結果の受信"])("%sが10秒で終わらなければ 504 を返す", async (stage) => {
    const never = new Promise<never>(() => {});
    if (stage === "接続") upstream.mockImplementation((_input, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    if (stage === "本文") upstream.mockImplementation(async () => new Response(new ReadableStream({ type: "bytes", pull: () => never })));
    let IMAGES = env.IMAGES;
    if (stage === "変換") IMAGES = { info: () => never } as unknown as ImagesBinding;
    if (stage === "変換結果の受信") IMAGES = fakeImages({ output: new ReadableStream({ pull: () => never }) }).binding;
    let settled = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = get(freshUrl(), { overrides: { IMAGES } }).finally(() => (settled = true));
    // Not vi.waitFor, which moves the fake clock.
    while (upstream.mock.calls.length === 0) await scheduler.wait(1);
    const signal = upstream.mock.calls[0]![1]!.signal!;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled).toBe(false);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    vi.useRealTimers();
    await expectError(await pending, 504, "timeout");
  });

  it("失敗しても、ログに元 URL を出さない", async () => {
    const url = freshUrl();
    upstream.mockRejectedValue(new TypeError(`failed ${url}`));
    await expectError(await get(url), 502, "fetch_failed");
    expect(logged).toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).not.toContain("example.com");
  });
});

describe("キャッシュ", () => {
  it("2回目は取得も変換もせず、同じ JPEG を返す。エンコードした URL でも同じ", async () => {
    const url = `${freshUrl()}?a=1&b=2`;
    const first = await get(url);
    const second = await get(encodeURIComponent(url), { ip: "203.0.113.2", overrides: { IMAGES: undefined } });
    expect(second.status).toBe(200);
    expect(second.headers.get("Content-Type")).toBe("image/jpeg");
    expectSafe(second);
    expect(await second.bytes()).toEqual(await first.bytes());
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("失敗はキャッシュしない", async () => {
    const url = freshUrl();
    upstream.mockImplementationOnce(async () => new Response(null, { status: 404 }));
    expect((await get(url)).status).toBe(502);
    expect((await get(url)).status).toBe(200);
  });
});

describe("上限", () => {
  it("キャッシュヒットも取得失敗も数え、11回目に Retry-After 付きの 429 を返す", async () => {
    const url = freshUrl();
    for (let i = 0; i < 9; i++) expect((await get(url)).status).toBe(200);
    upstream.mockImplementation(async () => new Response(null, { status: 404 }));
    expect((await get(freshUrl())).status).toBe(502);
    const response = await get(url);
    const retryAfter = Number(response.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(3_500);
    expect(retryAfter).toBeLessThanOrEqual(3_600);
    await expectError(response, 429, "rate_limited");
    expect((await get(url, { ip: "203.0.113.9" })).status).toBe(200);
  });

  it("400 は数えない", async () => {
    for (let i = 0; i < 15; i++) expect((await get("http://example.com/")).status).toBe(400);
    expect((await get(freshUrl())).status).toBe(200);
  });

  it("IPv6 は /64 で数え、X-Forwarded-For では変わらない", async () => {
    const url = freshUrl();
    for (let i = 1; i <= 10; i++) await get(url, { ip: `2001:db8::${i}`, headers: { "X-Forwarded-For": `198.51.100.${i}` } });
    expect((await get(url, { ip: "2001:db8::ffff" })).status).toBe(429);
    expect((await get(url, { ip: "2001:db8:0:1::1" })).status).toBe(200);
  });

  it("断った IP には、その間 Durable Object に聞かずに断り続ける", async () => {
    const url = freshUrl();
    for (let i = 0; i < 11; i++) await get(url);
    expect((await get(url, { overrides: { LIMITER: undefined } })).status).toBe(429);
  });

  it.each(["rate_limited", "daily_limit"])("%s で断った期限が過ぎたら、また受ける", async (reason) => {
    const until = Date.now() + 5_000;
    const overrides = { LIMITER: { getByName: () => ({ admit: async () => ({ ok: false, reason, until }) }) } };
    expect((await get(freshUrl(), { overrides })).status).not.toBe(200);
    const url = freshUrl();
    const clock = vi.spyOn(Date, "now").mockReturnValue(until - 1);
    expect((await get(url)).status).not.toBe(200);
    clock.mockReturnValue(until);
    expect((await get(url)).status).toBe(200);
  });

  it("1日の総数を超えたら 503 を返し、そのあとは Durable Object に聞かない", async () => {
    const admit = vi.fn(async () => ({ ok: false, reason: "daily_limit", until: Date.now() + 5_000 }));
    const overrides = { LIMITER: { getByName: () => ({ admit }) } };
    const response = await get(freshUrl(), { overrides });
    expect(response.headers.get("Retry-After")).toBe("5");
    await expectError(response, 503, "daily_limit");
    await expectError(await get(freshUrl(), { ip: "203.0.113.2", overrides }), 503, "daily_limit");
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it("新しい画像の上限を超えたら、取得せずに 503 を返す。キャッシュにあるものは返す", async () => {
    const url = freshUrl();
    await get(url);
    const stub = env.LIMITER.getByName("global");
    await Promise.all(Array.from({ length: 160 }, (_, i) => stub.claimImage(`h${i}`)));
    upstream.mockClear();
    await expectError(await get(freshUrl()), 503, "daily_limit");
    expect(upstream).not.toHaveBeenCalled();
    expect((await get(url)).status).toBe(200);
  });

  it("Durable Object が答えなければ、取得せずに 503 を返す", async () => {
    const overrides = { LIMITER: { getByName: () => ({ admit: () => Promise.reject(new Error("quota")) }) } };
    await expectError(await get(freshUrl(), { overrides }), 503, "unavailable");
    expect(upstream).not.toHaveBeenCalled();
  });
});
