import { lookup } from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { AuthData } from "@saleor/app-sdk/APL";
import { getJwksUrlFromSaleorApiUrl } from "@saleor/app-sdk/auth";
import { Agent } from "undici";
import type { Deadline } from "../deadline.ts";
import type { Env } from "../env.ts";

export type SaleorAuth = Pick<AuthData, "saleorApiUrl" | "token">;

const blockedIpv4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  blockedIpv4.addSubnet(address, prefix);
}

const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
const blockedIpv6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  blockedIpv6.addSubnet(address, prefix, "ipv6");
}

function isPublicAddress(address: string) {
  if (isIP(address) === 4) return !blockedIpv4.check(address);
  return (
    isIP(address) === 6 &&
    globalIpv6.check(address, "ipv6") &&
    !blockedIpv6.check(address, "ipv6")
  );
}

const lookupPublicAddresses: LookupFunction = (hostname, options, callback) => {
  // Check all addresses before handing any back to the socket, which uses them without re-resolving.
  lookup(hostname, { all: true }, (error, addresses) => {
    if (error) return callback(error, []);
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      return callback(new Error("Saleor host must resolve to public addresses"), []);
    }
    const candidates = addresses.filter(({ family }) => !options.family || family === options.family);
    const first = candidates[0];
    if (!first) return callback(new Error("No suitable address for the Saleor host"), []);
    if (options.all) return callback(null, candidates);
    callback(null, first.address, first.family);
  });
};

const publicDispatcher = new Agent({ connect: { lookup: lookupPublicAddresses } });

export function createSaleorClient(env: Pick<Env, "STAGE" | "ALLOW_HTTP" | "LOCAL_SALEOR_API_URL">) {
  const isLocalHttpEnabled = env.STAGE === "local" && env.ALLOW_HTTP;
  const localApi = isLocalHttpEnabled && env.LOCAL_SALEOR_API_URL
    ? new URL(env.LOCAL_SALEOR_API_URL).href
    : undefined;
  const localJwks = localApi && getJwksUrlFromSaleorApiUrl(localApi);

  function isConfiguredLocalUrl(url: URL) {
    return url.href === localApi || url.href === localJwks;
  }

  function getAllowedUrl(value: string) {
    const url = URL.parse(value);
    if (!url || url.username || url.password) return;
    if (url.protocol !== "https:" && !(isLocalHttpEnabled && url.protocol === "http:")) return;
    if (isConfiguredLocalUrl(url)) return url;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(hostname) && !isPublicAddress(hostname)) return;
    return url;
  }

  async function fetchSaleor(value: string, init: RequestInit) {
    const url = getAllowedUrl(value);
    if (!url) throw new Error("Saleor URL is not allowed");
    return fetch(url.href, {
      ...init,
      redirect: "error",
      ...(!isConfiguredLocalUrl(url) && { dispatcher: publicDispatcher }),
    });
  }

  function requestSaleor(
    auth: SaleorAuth,
    query: string,
    variables: Record<string, unknown> | undefined,
    deadline: Deadline,
  ) {
    return fetchSaleor(auth.saleorApiUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${auth.token}`, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
      signal: deadline.createSignal(),
    });
  }

  return { fetchSaleor, getAllowedUrl, requestSaleor };
}

export type SaleorClient = ReturnType<typeof createSaleorClient>;
