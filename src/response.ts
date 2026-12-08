// On every response: nothing from this host may run as a page or be sniffed into another type.
const SAFETY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
};

const IMAGE_MAX_AGE_SEC = 86_400;

// Builds a small JSON response that is never cached.
export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...SAFETY_HEADERS, ...headers },
  });
}

// `until` is the epoch ms before which a retry is refused too.
export function refusal(status: 429 | 503, error: string, until: number): Response {
  const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
  return jsonResponse(status, { error }, { "Retry-After": String(seconds) });
}

export function imageResponse(image: ReadableStream): Response {
  return new Response(image, {
    headers: { "Content-Type": "image/jpeg", "Cache-Control": `public, max-age=${IMAGE_MAX_AGE_SEC}`, ...SAFETY_HEADERS },
  });
}
