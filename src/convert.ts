import { Failure } from "./failure";

export const MAX_BYTES = 20_000_000;
const CHUNK_BYTES = 1_048_576;
// Fits in 2000x2000, as VRChat refuses more than 2048x2048.
const OPTIONS: RequestInitCfPropertiesImage = { width: 2_000, height: 2_000, fit: "scale-down", format: "jpeg", quality: 85, background: "white", anim: false };

// https://developers.cloudflare.com/images/reference/troubleshooting/
function imagesFailure(code: number): Failure {
  switch (code) {
    case 9402:
    case 9413:
      return new Failure(413, "too_large");
    case 9412:
    case 9520:
      return new Failure(415, "unsupported_image");
    // The month's free transformations are used up.
    case 9422:
      return new Failure(503, "monthly_limit");
    case 9504:
    case 9529:
      return new Failure(504, "timeout");
    case 9403:
    case 9404:
    case 9406:
    case 9407:
    case 9408:
    case 9419:
    case 9420:
    case 9421:
    case 9505:
    case 9509:
    case 9510:
    case 9519:
      return new Failure(502, "fetch_failed");
    default:
      return new Failure(502, "convert_failed");
  }
}

// Null if the response is a JPEG made by Images. Without Cf-Resized, Images did nothing and this is the original.
function failureOf({ status, headers }: Response): Failure | null {
  const resized = headers.get("Cf-Resized");
  const code = /\berr=(\d+)/.exec(resized ?? "")?.[1];
  if (code !== undefined) {
    // Only the number: the body may hold details of the image.
    console.error(`images failed: ${code}`);
    return imagesFailure(Number(code));
  }
  const ok = status === 200 && resized !== null && headers.get("Content-Type") === "image/jpeg";
  return ok ? null : new Failure(502, "convert_failed");
}

// Reads in large pieces, which costs less CPU time than one read per network packet.
async function readBody(body: ReadableStream): Promise<ArrayBuffer> {
  const reader = body.getReader({ mode: "byob" });
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.readAtLeast(CHUNK_BYTES, new Uint8Array(CHUNK_BYTES));
    if (value !== undefined && value.byteLength > 0) {
      total += value.byteLength;
      if (total > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Failure(413, "too_large");
      }
      chunks.push(value as Uint8Array<ArrayBuffer>);
    }
    if (done) return new Blob(chunks).arrayBuffer();
  }
}

// Has Cloudflare Images fetch the image and make it a JPEG. Nothing from the user's request is passed on.
// Images follows redirects itself, whatever `redirect` says, so only `source` has passed isAllowedSource.
// Read to the end here, so the timeout covers all of it and a broken image is never sent as a 200.
export async function convert(source: URL, signal: AbortSignal): Promise<ArrayBuffer> {
  try {
    const response = await fetch(source.href, { redirect: "manual", signal, cf: { image: OPTIONS } });
    const failure = failureOf(response);
    if (failure !== null || response.body === null) {
      await response.body?.cancel().catch(() => {});
      throw failure ?? new Failure(502, "convert_failed");
    }
    return await readBody(response.body);
  } catch (error) {
    throw error instanceof Failure ? error : new Failure(502, "fetch_failed");
  }
}
