// Who a request counts against: an IPv4 address, or an IPv6 /64, which is what one subscriber usually gets.
export function clientKey(ip: string | null): string {
  if (ip === null) return "unknown";
  if (!ip.includes(":")) return ip;
  const url = URL.parse(`http://[${ip}]`);
  if (url === null) return "unknown";
  const [head = "", tail] = url.hostname.slice(1, -1).split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  // IPv4-mapped (::ffff:a.b.c.d): all of IPv4 would share one /64.
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return groups
      .slice(6)
      .map((group) => parseInt(group, 16))
      .flatMap((value) => [value >> 8, value & 0xff])
      .join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
