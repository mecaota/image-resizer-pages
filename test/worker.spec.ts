import { createExecutionContext, reset, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BYTES } from "../src/convert";
import worker from "../src/index";
import { forgetRefusals } from "../src/refused";

const ORIGIN = "https://resize.pito.run";
let upstream: ReturnType<typeof vi.fn<typeof fetch>>;
let logged: ReturnType<typeof vi.spyOn>;
let serial = 0;

// What Images answers, as measured in production.
const jpeg = (body: BodyInit = "jpeg", headers: Record<string, string> = {}, status = 200) =>
  new Response(body, { status, headers: { "Content-Type": "image/jpeg", "Cf-Resized": "internal=ok/m q=0 n=392+0 c=66+120", ...headers } });
const imagesError = (code: number, status: number) => jpeg(`ERROR ${code}: https://example.com/`, { "Content-Type": "text/plain;charset=utf-8", "Cf-Resized": `err=${code}` }, status);

// The local Cache API outlives a test, so each uses URLs of its own.
const freshUrl = () => `https://example.com/${Date.now()}-${serial++}.png`;

beforeEach(() => {
  upstream = vi.fn<typeof fetch>(async () => jpeg());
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
  it("取得と変換を Images に任せ、利用者のヘッダーを送らない", async () => {
    const url = freshUrl();
    const response = await get(url, { headers: { Cookie: "secret=1", Authorization: "Bearer x", "User-Agent": "VRChat", "X-Forwarded-For": "203.0.113.1" } });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("jpeg");
    const [input, init] = upstream.mock.calls[0]!;
    expect(input).toBe(url);
    expect(init).toEqual({
      redirect: "manual",
      signal: expect.any(AbortSignal),
      cf: { image: { width: 2000, height: 2000, fit: "scale-down", format: "jpeg", quality: 85, background: "white", anim: false } },
    });
  });

  it("元サイトのヘッダーを返さない", async () => {
    upstream.mockImplementation(async () => jpeg("jpeg", { "Set-Cookie": "a=1", "Content-Security-Policy": "x", "Cache-Control": "private", "Content-Disposition": "attachment", ETag: '"x"' }));
    const response = await get(freshUrl());
    expect([...response.headers.keys()].sort()).toEqual(["cache-control", "content-security-policy", "content-type", "x-content-type-options"]);
    expect(response.headers.get("Content-Type")).toBe("image/jpeg");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400");
    expectSafe(response);
  });

  it.each([
    ["Images が変換していない", () => new Response("original", { headers: { "Content-Type": "image/jpeg" } })],
    ["GIF のまま", () => jpeg("original", { "Content-Type": "image/gif" })],
    ["SVG のまま", () => jpeg("original", { "Content-Type": "image/svg+xml" })],
    ["HTML", () => jpeg("original", { "Content-Type": "text/html" })],
    ["リダイレクト", () => jpeg("original", { Location: "https://example.com/" }, 302)],
    ["206", () => jpeg("original", {}, 206)],
    ["404", () => jpeg("original", {}, 404)],
    ["本文なし", () => new Response(null, { headers: { "Content-Type": "image/jpeg", "Cf-Resized": "internal=ok/m" } })],
  ])("%s の応答は返さない", async (_name, answer) => {
    upstream.mockImplementation(async () => answer());
    await expectError(await get(freshUrl()), 502, "convert_failed");
  });

  it.each([
    [9402, 413, "too_large"],
    [9413, 413, "too_large"],
    [9412, 415, "unsupported_image"],
    [9520, 415, "unsupported_image"],
    [9422, 503, "monthly_limit"],
    [9504, 504, "timeout"],
    [9529, 504, "timeout"],
    [9403, 502, "fetch_failed"],
    [9404, 502, "fetch_failed"],
    [9408, 502, "fetch_failed"],
    [9421, 502, "fetch_failed"],
    [9505, 502, "fetch_failed"],
    [9509, 502, "fetch_failed"],
    [9401, 502, "convert_failed"],
    [9999, 502, "convert_failed"],
  ])("Images のエラー %d は %d %s にし、番号だけをログに出す", async (code, status, error) => {
    upstream.mockImplementation(async () => imagesError(code, 403));
    await expectError(await get(freshUrl()), status, error);
    expect(logged.mock.calls).toEqual([[`images failed: ${code}`], [`request failed: ${error}`]]);
  });

  it("エラー番号があれば、200 の JPEG でも返さない", async () => {
    upstream.mockImplementation(async () => jpeg("x", { "Cf-Resized": "err=9422" }));
    await expectError(await get(freshUrl()), 503, "monthly_limit");
  });

  it("20MBちょうどは受け、1バイトでも超えたら 413 を返す", async () => {
    const sized = (size: number) => async () => jpeg(new Blob([new Uint8Array(size)]).stream());
    upstream.mockImplementation(sized(MAX_BYTES));
    expect((await (await get(freshUrl())).bytes()).length).toBe(MAX_BYTES);
    upstream.mockImplementation(sized(MAX_BYTES + 1));
    await expectError(await get(freshUrl()), 413, "too_large");
  });

  it("途中で切れたら、200 で返さない", async () => {
    let pulls = 0;
    upstream.mockImplementation(async () =>
      jpeg(
        new ReadableStream({
          type: "bytes",
          pull(controller) {
            if (pulls++ === 0) controller.enqueue(new Uint8Array(10));
            else controller.error(new Error("cut"));
          },
        }),
      ),
    );
    await expectError(await get(freshUrl()), 502, "fetch_failed");
  });

  it.each(["接続", "本文"])("%sが10秒で終わらなければ 504 を返す", async (stage) => {
    if (stage === "接続") upstream.mockImplementation((_input, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))));
    else upstream.mockImplementation(async () => jpeg(new ReadableStream({ type: "bytes", pull: () => new Promise<never>(() => {}) })));
    let settled = false;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = get(freshUrl()).finally(() => (settled = true));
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

  it.each(["1.1 image-resizing", "1.1 varnish, 1.1 image-resizing-proxy"])("Images から来た要求（Via: %s）は、数えずに断る", async (via) => {
    await expectError(await get(freshUrl(), { headers: { Via: via }, overrides: { LIMITER: undefined } }), 403, "request_loop");
    expect(upstream).not.toHaveBeenCalled();
  });

  it("ほかの Via は断らない", async () => {
    expect((await get(freshUrl(), { headers: { Via: "1.1 proxy" } })).status).toBe(200);
  });
});

describe("キャッシュ", () => {
  it("2回目は取得も変換もせず、同じ JPEG を返す。エンコードした URL でも同じ", async () => {
    const url = `${freshUrl()}?a=1&b=2`;
    const first = await get(url);
    const second = await get(encodeURIComponent(url), { ip: "203.0.113.2" });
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
