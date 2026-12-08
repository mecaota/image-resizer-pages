import { clientKey } from "./client";
import { convert } from "./convert";
import { Failure } from "./failure";
import { type Admission, LIMITER_NAME } from "./limiter";
import { knownRefusal, rememberRefusal } from "./refused";
import { imageResponse, jsonResponse, refusal } from "./response";
import { parseSource } from "./source";
import { withTimeout } from "./timeout";

const TIMEOUT_MS = 10_000;
// Part of the cache key. Raise it when the output changes.
const OUTPUT_VERSION = "1";

// Only the name: the message of a failed fetch may hold the image's URL.
function nameOf(error: unknown): string {
  return error instanceof Failure ? error.message : error instanceof Error ? error.name : "unknown";
}

function refuse({ reason, until }: Extract<Admission, { ok: false }>): Response {
  return refusal(reason === "rate_limited" ? 429 : 503, reason, until);
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function serve(source: URL, request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const client = clientKey(request.headers.get("CF-Connecting-IP"));
  const known = knownRefusal(client);
  if (known !== null) return refuse(known);
  const limiter = env.LIMITER.getByName(LIMITER_NAME);
  const admission = await limiter.admit(client);
  if (!admission.ok) {
    rememberRefusal(client, admission);
    return refuse(admission);
  }

  const cacheKey = `https://resize.pito.run/${OUTPUT_VERSION}?src=${encodeURIComponent(source.href)}`;
  const cached = await caches.default.match(cacheKey);
  if (cached !== undefined) return cached;

  const claim = await limiter.claimImage(await sha256(source.href));
  if (!claim.ok) return refuse(claim);

  const image = await withTimeout(TIMEOUT_MS, (signal) => convert(source, signal));
  const response = imageResponse(image);
  ctx.waitUntil(caches.default.put(cacheKey, response.clone()).catch((error) => console.error(`cache put failed: ${nameOf(error)}`)));
  return response;
}

// Anything but a valid GET is answered at once, without waking the Durable Object.
export async function handleRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const { pathname, search } = new URL(request.url);
  // Images fetching from here, after a redirect: a loop.
  if (request.headers.get("Via")?.includes("image-resizing")) return jsonResponse(403, { error: "request_loop" });
  if (pathname !== "/") return jsonResponse(404, { error: "not_found" });
  if (request.method !== "GET") return jsonResponse(405, { error: "method_not_allowed" }, { Allow: "GET" });
  const source = parseSource(search);
  if (source === null) return jsonResponse(400, { error: "invalid_url" });
  try {
    return await serve(source, request, env, ctx);
  } catch (error) {
    console.error(`request failed: ${nameOf(error)}`);
    // Not a Failure: the Durable Object did not answer, such as when its free quota is used up.
    return error instanceof Failure ? jsonResponse(error.status, { error: error.message }) : jsonResponse(503, { error: "unavailable" });
  }
}
