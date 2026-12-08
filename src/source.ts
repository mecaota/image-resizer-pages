const PREFIX = "?url=";
const MAX_URL_LENGTH = 2_048;
// Names that are not on the public Internet, and this zone: each is refused with its subdomains.
const BLOCKED_DOMAINS = ["pito.run", "localhost", "local", "internal", "home.arpa"];
const IPV4 = /^\d+\.\d+\.\d+\.\d+$/;
const HOSTNAME = /^(?:[a-z0-9_-]+\.)+[a-z0-9-]+$/;

// True for a URL the Worker may fetch. The URL parser has already lowercased the host
// and turned forms such as `0x7f.1` and `2130706433` into dotted IPv4.
export function isAllowedSource(url: URL): boolean {
  const { hostname } = url;
  if (url.href.length > MAX_URL_LENGTH) return false;
  // An explicit :443 is dropped by the parser.
  if (url.protocol !== "https:" || url.port !== "") return false;
  if (url.username !== "" || url.password !== "") return false;
  // Needs two labels or more; refuses IPv6 and a trailing dot.
  if (!HOSTNAME.test(hostname) || IPV4.test(hostname)) return false;
  return !BLOCKED_DOMAINS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`));
}

// The image URL is everything after `?url=`, so one with `?` and `&` can be pasted as it is.
// `search` is the raw query string of the request. Null if there is no URL the Worker may fetch.
export function parseSource(search: string): URL | null {
  if (!search.startsWith(PREFIX)) return null;
  let text = search.slice(PREFIX.length);
  if (/^https%3a/i.test(text)) {
    try {
      text = decodeURIComponent(text);
    } catch {
      return null;
    }
  }
  // The parser alone would also take `https:host` and `https:\\host`.
  if (!/^https:\/\//i.test(text) || text.length > MAX_URL_LENGTH) return null;
  const url = URL.parse(text);
  if (url === null) return null;
  url.hash = "";
  return isAllowedSource(url) ? url : null;
}
