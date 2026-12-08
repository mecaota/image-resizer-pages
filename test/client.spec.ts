import { describe, expect, it } from "vitest";
import { clientKey } from "../src/client";
import { dailyLimit } from "../src/policy";

describe("clientKey", () => {
  it.each([
    ["203.0.113.5", "203.0.113.5"],
    ["2001:db8:1:2:3:4:5:6", "2001:db8:1:2::/64"],
    ["2001:DB8:1:2::1", "2001:db8:1:2::/64"],
    ["2001:0db8:0001:0002:ffff::", "2001:db8:1:2::/64"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["::ffff:203.0.113.5", "203.0.113.5"],
    ["zz::1", "unknown"],
    [null, "unknown"],
  ])("%s は %s として数える", (ip, key) => {
    expect(clientKey(ip)).toBe(key);
  });
});

describe("dailyLimit", () => {
  it.each([
    ["5", 5],
    ["0", 0],
    [5, 5],
    ["", 160],
    ["abc", 160],
    ["-1", 160],
    ["1.5", 160],
    [undefined, 160],
  ])("%j は %d 回", (value, limit) => {
    expect(dailyLimit(value, 160)).toBe(limit);
  });
});
