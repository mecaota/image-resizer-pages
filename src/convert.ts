import { Failure } from "./failure";

const MAX_SIDE = 2_000;
const MAX_PIXELS = 50_000_000;
const QUALITY = 85;
// SVG is left out because Images passes it through, scripts and all.
const INPUT_FORMATS = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/tiff"];

// https://developers.cloudflare.com/images/reference/troubleshooting/
function imagesFailure(error: unknown): Failure {
  if (error instanceof Failure) return error;
  switch ((error as { code?: unknown } | null)?.code) {
    case 9402:
    case 9413:
      return new Failure(413, "too_large");
    case 9412:
    case 9520:
      return new Failure(415, "unsupported_image");
    // The month's free transformations are used up.
    case 9422:
      return new Failure(503, "monthly_limit");
    case 9529:
      return new Failure(504, "timeout");
    default:
      return new Failure(502, "convert_failed");
  }
}

// Each use of Images reads a stream to its end. Not a Blob's stream: that comes in pieces of 4 KB,
// and the Images binding spends CPU time on each piece.
function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

// Re-encodes an image as a JPEG that fits in 2000x2000; VRChat refuses more than 2048x2048.
// Read to the end here, so the timeout covers all of it and a broken image is never sent as a 200.
export async function convert(images: ImagesBinding, chunks: Uint8Array[]): Promise<ArrayBuffer> {
  try {
    const info = await images.info(streamOf(chunks));
    if (!INPUT_FORMATS.includes(info.format) || !("width" in info)) throw new Failure(415, "unsupported_image");
    if (info.width * info.height > MAX_PIXELS) throw new Failure(413, "too_large");
    const result = await images
      .input(streamOf(chunks))
      .transform({ width: MAX_SIDE, height: MAX_SIDE, fit: "scale-down" })
      .output({ format: "image/jpeg", quality: QUALITY, background: "#ffffff", anim: false });
    if (result.contentType() !== "image/jpeg") throw new Failure(502, "convert_failed");
    return await new Response(result.image()).arrayBuffer();
  } catch (error) {
    throw imagesFailure(error);
  }
}
