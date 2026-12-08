import { Failure } from "./failure";
import { isAllowedSource } from "./source";

export const MAX_BYTES = 20_000_000;
const MAX_REDIRECTS = 3;
const REDIRECTS = [301, 302, 303, 307, 308];
const CHUNK_BYTES = 1_048_576;
// Nothing from the user's request is passed on. No AVIF: Images does not read it.
const HEADERS = { Accept: "image/webp,image/png,image/jpeg,image/gif,image/*;q=0.5", "User-Agent": "image-converter (+https://resize.pito.run)" };

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

// Follows redirects by hand, as each target must pass the same checks.
async function fetchImage(source: URL, signal: AbortSignal): Promise<Response> {
  let url = source;
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url.href, { headers: HEADERS, redirect: "manual", signal });
    if (response.status === 200) return response;
    await discard(response);
    const location = response.headers.get("Location");
    if (!REDIRECTS.includes(response.status) || location === null || redirects >= MAX_REDIRECTS) throw new Failure(502, "fetch_failed");
    const next = URL.parse(location, url.href);
    if (next === null || !isAllowedSource(next)) throw new Failure(502, "fetch_failed");
    url = next;
  }
}

// Reads in large pieces, which costs less CPU time than one read per network packet.
async function readBody(body: ReadableStream): Promise<Uint8Array[]> {
  const reader = body.getReader({ mode: "byob" });
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.readAtLeast(CHUNK_BYTES, new Uint8Array(CHUNK_BYTES));
    if (value !== undefined && value.byteLength > 0) {
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Failure(413, "too_large");
      }
      chunks.push(value);
    }
    if (done) return chunks;
  }
}

// The bytes at `source`, in pieces.
export async function download(source: URL, signal: AbortSignal): Promise<Uint8Array[]> {
  try {
    const response = await fetchImage(source, signal);
    if (response.body === null) throw new Failure(502, "fetch_failed");
    if (Number(response.headers.get("Content-Length") ?? 0) > MAX_BYTES) {
      await discard(response);
      throw new Failure(413, "too_large");
    }
    return await readBody(response.body);
  } catch (error) {
    throw error instanceof Failure ? error : new Failure(502, "fetch_failed");
  }
}
