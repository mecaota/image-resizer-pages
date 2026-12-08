import { describe, expect, it } from "vitest";
import { parseSource } from "../src/source";

const parse = (text: string) => parseSource(new URL(`https://resize.pito.run/?src=${text}`).search)?.href ?? null;

describe("parseSource", () => {
  it("src= より後ろの全部を元 URL とみなす", () => {
    expect(parse("https://example.com/a.png?x=1&y=2&src=3")).toBe("https://example.com/a.png?x=1&y=2&src=3");
  });

  it("全体をエンコードした形も、エンコードしない形と同じ URL になる", () => {
    const url = "https://example.com/a%20b.png?x=1&y=%26";
    expect(parse(encodeURIComponent(url))).toBe(url);
    expect(parse(url)).toBe(url);
  });

  it("日本語の URL を受ける", () => {
    expect(parse("https://example.com/画像.png")).toBe("https://example.com/%E7%94%BB%E5%83%8F.png");
  });

  it("# より後ろは捨て、明示した 443 は受ける", () => {
    expect(parse(encodeURIComponent("https://example.com:443/a.png#top"))).toBe("https://example.com/a.png");
  });

  it.each(["", "?", "?x=1", "?url=https://example.com/", "?x=1&src=https://example.com/", "?SRC=https://example.com/"])("%j は受けない", (search) => {
    expect(parseSource(search)).toBeNull();
  });

  it.each([
    "http://example.com/a.png",
    "ftp://example.com/a.png",
    "data:image/png;base64,AAAA",
    "//example.com/a.png",
    "https:example.com/a.png",
    "https:/example.com/a.png",
    "https%253A%252F%252Fexample.com",
    "https%3A%2F%2Fexample.com%2F%E0%A4%A",
    "https://example.com:8443/a.png",
    "https://example.com:80/a.png",
    "https://user@example.com/a.png",
    "https://user:pass@example.com/a.png",
    "https://:pass@example.com/a.png",
    "https://pito.run/a.png",
    "https://resize.pito.run/?src=https://example.com/a.png",
    "https://POWER.PITO.RUN/consumption.json",
    "https://ｐｉｔｏ.run/",
    "https://pito%2Erun/",
    "https://127.0.0.1/",
    "https://8.8.8.8/",
    "https://2130706433/",
    "https://0x7f.1/",
    "https://0177.0.0.1/",
    "https://１２７.0.0.1/",
    "https://127。0。0。1/",
    "https://169.254.169.254/latest/meta-data/",
    "https://[::1]/",
    "https://[::ffff:127.0.0.1]/",
    "https://[2606:4700::1111]/",
    "https://localhost/",
    "https://a.localhost/",
    "https://printer.local/",
    "https://metadata.google.internal/",
    "https://router.home.arpa/",
    "https://intranet/",
    "https://example.com./a.png",
    "https://pito.run./",
    "https://localhost./",
    "https://./",
    `https://example.com/${"a".repeat(2_048)}`,
  ])("%s は受けない", (text) => {
    expect(parse(text)).toBeNull();
    expect(parse(encodeURIComponent(text))).toBeNull();
  });

  it("名前が似ているだけのホストは受ける", () => {
    expect(parse("https://notpito.run/a.png")).not.toBeNull();
    expect(parse("https://pito.run.example.com/a.png")).not.toBeNull();
    expect(parse("https://日本.jp/a.png")).toBe("https://xn--wgv71a.jp/a.png");
  });

  it("2,048文字ちょうどは受ける", () => {
    const url = "https://example.com/".padEnd(2_048, "a");
    expect(parse(url)).toBe(url);
    expect(parse(`${url}a`)).toBeNull();
  });
});
