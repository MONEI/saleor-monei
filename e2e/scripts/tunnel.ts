import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { compose, generatedDirectory, generatedEnvFile } from "./compose.ts";

const tunnelServices = ["cloudflared", "cloudflared-storefront"] as const;
const quickTunnelUrl = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\b/;
const quickTunnelHost = /\b[a-z0-9-]+\.trycloudflare\.com\b/gi;
const requestFailed = /failed to request quick tunnel|\b429\b/i;
const registrationTimeout = 30_000;
const retryDelays = [15_000, 30_000, 60_000];

type TunnelService = (typeof tunnelServices)[number];

function readTunnelLogs(service: TunnelService, options: string[] = []) {
  return compose(["logs", "--no-color", "--no-log-prefix", ...options, service], { capture: true });
}

async function waitForRegistration(service: TunnelService) {
  const deadline = Date.now() + registrationTimeout;

  while (Date.now() < deadline) {
    const logs = readTunnelLogs(service);
    if (logs.includes("Registered tunnel connection")) {
      const url = logs.match(quickTunnelUrl)?.[0];
      if (url) return url;
    }
    if (requestFailed.test(logs)) return undefined;
    await setTimeout(1_000);
  }
}

async function connectTunnel(service: TunnelService) {
  let url = await waitForRegistration(service);
  for (const delay of retryDelays) {
    if (url) break;
    console.warn(`[${service}] Quick tunnel did not register. Recreating in ${delay / 1_000}s.`);
    await setTimeout(delay);
    compose(["up", "-d", "--no-deps", "--force-recreate", service]);
    url = await waitForRegistration(service);
  }
  return url;
}

function printTunnelDiagnostics() {
  for (const service of tunnelServices) {
    let logs: string;
    try {
      logs = readTunnelLogs(service, ["--tail", "12"]).trim();
    } catch {
      logs = "Could not read the container logs.";
    }
    const masked = logs.replaceAll(quickTunnelHost, "[masked]");
    console.error(`[${service}] Last log lines:\n${masked || "(no logs)"}`);
  }
}

export async function startTunnels() {
  compose(["up", "-d", ...tunnelServices]);
  const [publicBaseUrl, storefrontUrl] = await Promise.all(tunnelServices.map(connectTunnel));
  if (!publicBaseUrl || !storefrontUrl) {
    printTunnelDiagnostics();
    throw new Error("Timed out waiting for the Cloudflare quick tunnels to connect");
  }
  await mkdir(generatedDirectory, { recursive: true });
  await writeFile(
    generatedEnvFile,
    `PUBLIC_BASE_URL=${publicBaseUrl}\nE2E_STOREFRONT_URL=${storefrontUrl}\n`,
  );
  return { publicBaseUrl, storefrontUrl };
}

export async function waitForPublicUrl(url: string, service: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await fetch(url, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
    const ready = response?.ok;
    await response?.body?.cancel();
    if (ready) return;
    await setTimeout(1_000);
  }
  throw new Error(`Timed out waiting for the ${service} tunnel to serve HTTP requests`);
}
