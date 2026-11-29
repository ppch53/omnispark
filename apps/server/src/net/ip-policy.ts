import net from "node:net";

const IPV4_BLOCKS: [number, number][] = [
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10/8
  [0x64400000, 10], // 100.64/10
  [0x7f000000, 8], // 127/8
  [0xa9fe0000, 16], // 169.254/16
  [0xac100000, 12], // 172.16/12
  [0xc0000000, 24], // 192.0.0/24
  [0xc0000200, 24], // 192.0.2/24
  [0xc0a80000, 16], // 192.168/16
  [0xc6120000, 15], // 198.18/15
  [0xc6336400, 24], // 198.51.100/24
  [0xcb007100, 24], // 203.0.113/24
  [0xe0000000, 4], // 224/4
  [0xf0000000, 4], // 240/4
];

function parseIpv4(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out = out * 256 + n;
  }
  return out >>> 0;
}

/** Parse an IPv6 address (compressed forms allowed) into 16 bytes, or null. */
function parseIpv6(ip: string): Uint8Array | null {
  if (ip.includes("%")) return null; // zoned addresses rejected
  if (net.isIP(ip) !== 6) return null;
  // handle embedded ipv4 tail
  let input = ip;
  let v4Tail: number[] = [];
  const v4Match = input.match(/(.+:)(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Match) {
    const v4 = parseIpv4(v4Match[2]!);
    if (v4 == null) return null;
    v4Tail = [(v4 >>> 24) & 0xff, (v4 >>> 16) & 0xff, (v4 >>> 8) & 0xff, v4 & 0xff];
    input = v4Match[1]!.replace(/::$/, "::").replace(/:$/, ":");
    input = v4Match[1]!;
  }
  const sides = input.split("::");
  if (sides.length > 2) return null;
  const head = sides[0] ? sides[0].split(":").filter((x) => x !== "") : [];
  const tail = sides.length === 2 && sides[1] ? sides[1]!.split(":").filter((x) => x !== "") : [];
  const groups: number[] = [];
  const parse16 = (h: string): number | null => {
    if (!/^[0-9a-fA-F]{1,4}$/.test(h)) return null;
    return parseInt(h, 16);
  };
  const headNums = head.map(parse16);
  const tailNums = tail.map(parse16);
  if (headNums.some((x) => x == null) || tailNums.some((x) => x == null)) return null;
  const totalGroups = headNums.length + tailNums.length + (v4Tail.length ? 2 : 0);
  if (sides.length === 1 && totalGroups !== 8) return null;
  if (totalGroups > 8) return null;
  const zeros = 8 - totalGroups;
  const all = [...(headNums as number[]), ...Array(Math.max(zeros, 0)).fill(0), ...(tailNums as number[])];
  if (v4Tail.length) {
    all.push((v4Tail[0]! << 8) | v4Tail[1]!, (v4Tail[2]! << 8) | v4Tail[3]!);
  }
  if (all.length !== 8) return null;
  const bytes = new Uint8Array(16);
  all.forEach((g, i) => {
    bytes[i * 2] = (g >> 8) & 0xff;
    bytes[i * 2 + 1] = g & 0xff;
  });
  for (const g of all) groups.push(g);
  return bytes;
}

function v6InPrefix(bytes: Uint8Array, prefixBytes: Uint8Array, bits: number): boolean {
  const fullBytes = Math.floor(bits / 8);
  for (let i = 0; i < fullBytes; i++) {
    if (bytes[i] !== prefixBytes[i]) return false;
  }
  const rem = bits % 8;
  if (rem === 0) return true;
  const mask = (0xff << (8 - rem)) & 0xff;
  return (bytes[fullBytes]! & mask) === (prefixBytes[fullBytes]! & mask);
}

function v6FromHex(hex: string): Uint8Array {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

const V6_GLOBAL_UNICAST = { bytes: v6FromHex("20000000000000000000000000000000"), bits: 3 };
const V6_BLOCKS: { bytes: Uint8Array; bits: number }[] = [
  { bytes: v6FromHex("20010db8000000000000000000000000"), bits: 32 }, // documentation
  { bytes: v6FromHex("20020000000000000000000000000000"), bits: 16 }, // 6to4
  { bytes: v6FromHex("0064ff9b000000000000000000000000"), bits: 96 }, // NAT64
  { bytes: v6FromHex("0064ff9b000100000000000000000000"), bits: 48 }, // NAT64 local
];

export function isPublicAddress(ipIn: string): boolean {
  let ip = ipIn.trim();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (ip.includes("%")) return false;

  const v4 = parseIpv4(ip);
  if (v4 != null) {
    for (const [base, bits] of IPV4_BLOCKS) {
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((v4 & mask) === (base & mask)) return false;
    }
    return true;
  }

  const v6 = parseIpv6(ip);
  if (v6) {
    if (!v6InPrefix(v6, V6_GLOBAL_UNICAST.bytes, V6_GLOBAL_UNICAST.bits)) return false;
    for (const block of V6_BLOCKS) {
      if (v6InPrefix(v6, block.bytes, block.bits)) return false;
    }
    return true;
  }
  return false;
}

export interface StaticUrlRules {
  allowHttp?: boolean;
  allowedPorts?: number[];
}

/** Static (pre-DNS) URL validation per §7. Returns the parsed URL or throws. */
export function validateStaticUrl(raw: string, rules: StaticUrlRules = {}): URL {
  const allowHttp = rules.allowHttp === true;
  const allowedPorts = rules.allowedPorts ?? (allowHttp ? [443, 80] : [443]);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("ssrf_blocked");
  }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new Error("ssrf_blocked");
  }
  if (url.username !== "" || url.password !== "") throw new Error("ssrf_blocked");
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  if (!allowedPorts.includes(port)) throw new Error("ssrf_blocked");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "" || host === "localhost" || host.endsWith(".localhost")) {
    throw new Error("ssrf_blocked");
  }
  // WHATWG normalizes numeric/hex/octal ipv4 forms into dotted quads during parse
  if (net.isIP(host) !== 0 || parseIpv4(host) != null) {
    if (!isPublicAddress(host)) throw new Error("ssrf_blocked");
  }
  return url;
}
