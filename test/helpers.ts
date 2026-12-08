// A PNG of one RGBA color.
export async function png(width: number, height: number, rgba: [number, number, number, number] = [200, 30, 30, 255]): Promise<Uint8Array<ArrayBuffer>> {
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let i = 0; i < raw.length; i++) {
    const column = i % (width * 4 + 1);
    if (column > 0) raw[i] = rgba[(column - 1) % 4]!;
  }
  const data = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", data), chunk("IEND", new Uint8Array())];
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

function chunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (const byte of out.subarray(4, 8 + data.length)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  view.setUint32(8 + data.length, ~crc >>> 0);
  return out;
}

// Width and height of a JPEG, from its SOF segment.
export function jpegSize(bytes: Uint8Array): [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(0) !== 0xffd8) throw new Error("not a JPEG");
  for (let at = 2; ; at += 2 + view.getUint16(at + 2)) {
    const marker = view.getUint16(at);
    if (marker === 0xffc0 || marker === 0xffc2) return [view.getUint16(at + 7), view.getUint16(at + 5)];
  }
}

// An Images binding that reports `info` and answers with `output`; records what it is asked.
export function fakeImages({ info = { format: "image/png", fileSize: 1, width: 10, height: 10 } as unknown, output = "jpeg", contentType = "image/jpeg" }: { info?: unknown; output?: string | Error | ReadableStream; contentType?: string } = {}) {
  const calls: unknown[] = [];
  const transformer = {
    transform(options: unknown) {
      calls.push(options);
      return transformer;
    },
    async output(options: unknown) {
      calls.push(options);
      if (output instanceof Error) throw output;
      return { contentType: () => contentType, image: () => (typeof output === "string" ? new Blob([output]).stream() : output) };
    },
  };
  const binding = {
    async info() {
      if (info instanceof Error) throw info;
      return info;
    },
    input: () => transformer,
  } as unknown as ImagesBinding;
  return { binding, calls };
}

export function imagesError(code: number): Error {
  return Object.assign(new Error("images"), { code });
}
