import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { parseEnv } from "node:util";
import { unzipSync } from "fflate";
import { buyerEmail, type SeedData } from "./seed.ts";
import { quickTunnelHost } from "./tunnel.ts";

type SensitiveValue = readonly [label: string, value: string];

const isRunnerOnly = process.argv[2] === "--runner";
const artifactDirectories = isRunnerOnly ? [".generated/smoke-results"] : ["playwright-report", "test-results"];
const reportDataTag = '<template id="playwrightReportBase64">data:application/zip;base64,';

function artifactLeaks(values: SensitiveValue[]) {
  const findings = new Set<string>();

  function inspect(name: string, data: Buffer) {
    for (const [label, value] of values) {
      if (name.includes(value) || data.includes(value)) findings.add(label);
    }

    if (name.endsWith(".zip")) {
      inspectArchive(data);
    } else if (name === "index.html") {
      // Playwright embeds the report JSON as a base64 ZIP in the HTML.
      const html = data.toString("utf8");
      const marker = html.indexOf(reportDataTag);
      if (marker === -1) return;
      const start = marker + reportDataTag.length;
      const end = html.indexOf("</template>", start);
      if (end === -1) throw new Error("Incomplete Playwright report");
      inspectArchive(Buffer.from(html.slice(start, end), "base64"));
    }
  }

  function inspectArchive(data: Buffer) {
    for (const [name, content] of Object.entries(unzipSync(data))) {
      inspect(name, Buffer.from(content));
    }
  }

  for (const directory of artifactDirectories.filter((path) => existsSync(path))) {
    for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) inspect(entry.name, readFileSync(join(entry.parentPath, entry.name)));
    }
  }

  return [...findings];
}

function printMaskedLogs(source: string, logs: string, values: SensitiveValue[]) {
  let masked = logs;
  for (const [, value] of values) masked = masked.replaceAll(value, "[masked]");
  masked = masked.replaceAll(quickTunnelHost, "[masked]");
  for (const line of masked.trimEnd().split("\n")) {
    if (line) console.log(`[${source}] ${line}`);
  }
}

async function scan() {
  const key = process.env.MONEI_TEST_API_KEY;
  if (!key) {
    console.error("MONEI_TEST_API_KEY is required to scan the e2e output");
    return false;
  }

  const stdin = await text(process.stdin);
  const appLogs = isRunnerOnly ? "" : stdin;
  const runnerLogs = isRunnerOnly ? stdin : process.argv[2] ? readFileSync(process.argv[2], "utf8") : "";
  const seedPath = ".generated/seed.json";
  const seed = existsSync(seedPath) ? (JSON.parse(readFileSync(seedPath, "utf8")) as SeedData) : undefined;
  const tunnelPath = ".generated/app.env";
  const tunnels = existsSync(tunnelPath) ? parseEnv(readFileSync(tunnelPath, "utf8")) : {};

  const keyCheck: SensitiveValue = ["MONEI test API key", key];
  const email = seed?.buyer.email ?? buyerEmail;
  const appChecks: SensitiveValue[] = [keyCheck, ["buyer email", email]];
  for (const [label, url] of [
    ["app tunnel host", tunnels.PUBLIC_BASE_URL],
    ["Saleor tunnel host", tunnels.SALEOR_PUBLIC_URL],
    ["storefront tunnel host", tunnels.E2E_STOREFRONT_URL],
  ] as const) {
    if (url) appChecks.push([label, new URL(url).hostname]);
  }

  const artifactChecks = [keyCheck];
  const mask = [...appChecks];
  if (seed) {
    const buyerPassword: SensitiveValue = ["buyer password", seed.buyer.password];
    artifactChecks.push(buyerPassword);
    mask.push(buyerPassword, ["staff password", seed.staff.password]);
  }
  printMaskedLogs("e2e", runnerLogs, mask);
  printMaskedLogs("app", appLogs, mask);

  const logFindings = appChecks.filter(([, value]) => appLogs.includes(value)).map(([label]) => label);
  if (logFindings.length) console.error(`App logs contain: ${logFindings.join(", ")}`);

  if (!seed && artifactDirectories.some((path) => existsSync(path))) {
    console.error("Generated Saleor seed data is required to scan Playwright artifacts");
    return false;
  }
  const artifactFindings = artifactLeaks(artifactChecks);
  if (artifactFindings.length) console.error(`Playwright artifacts contain: ${artifactFindings.join(", ")}`);

  return !logFindings.length && !artifactFindings.length;
}

try {
  if (!(await scan())) process.exitCode = 1;
} catch {
  // Parsing errors can include the input being scanned.
  console.error("Could not scan the e2e logs and Playwright artifacts");
  process.exitCode = 1;
}
