import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { Monei } from "@monei-js/node-sdk";
import { compose, generatedEnvFile } from "./compose.ts";
import { saleorClient } from "./saleor.ts";
import { buyerEmail, seed, seedFile } from "./seed.ts";
import { startTunnels, waitForPublicUrl } from "./tunnel.ts";

const staffEmail = "staff@example.test";
const saleorApi = "http://saleor-api.saleor.test:8000/graphql/";
const generatedEnv = ["--env-file", ".env", "--env-file", generatedEnvFile];

async function checkMonei() {
  const apiKey = process.env.MONEI_TEST_API_KEY;
  if (!apiKey) throw new Error("MONEI_TEST_API_KEY is required in e2e/.env");
  if (!apiKey.startsWith("pk_test_")) {
    throw new Error("MONEI_TEST_API_KEY must be a MONEI test key");
  }

  let methods;
  try {
    const monei = new Monei(apiKey, {
      accountId: process.env.MONEI_TEST_ACCOUNT_ID || undefined,
      userAgent: "MONEI/Saleor/e2e",
      timeout: 10_000,
    });
    methods = await monei.paymentMethods.getAllowed();
  } catch {
    // SDK errors can include authentication headers.
    throw new Error("MONEI did not return the allowed payment methods for the test key");
  }
  if (methods.livemode !== false) throw new Error("MONEI did not return a test-mode account");
  const required = process.env.E2E_APP_URL ? ["card"] : ["card", "bizum", "paypal", "applePay", "googlePay"];
  const missing = required.filter((method) => !methods.paymentMethods.includes(method));
  if (missing.length) throw new Error(`MONEI test account is missing: ${missing.join(", ")}`);
}

async function seedStack() {
  const { E2E_STAFF_PASSWORD, PUBLIC_BASE_URL, E2E_STOREFRONT_URL, SALEOR_PUBLIC_URL } = process.env;
  if (!E2E_STAFF_PASSWORD || !PUBLIC_BASE_URL || !E2E_STOREFRONT_URL) {
    throw new Error("The e2e staff account and tunnel configuration are required to seed Saleor");
  }

  const { shop } = await saleorClient(saleorApi)<{ shop: { domain: { url: string } } }>(
    "query SaleorPublicUrl { shop { domain { url } } }",
  );
  if (SALEOR_PUBLIC_URL && new URL(shop.domain.url).origin !== new URL(SALEOR_PUBLIC_URL).origin) {
    throw new Error("Saleor does not report the HTTPS tunnel as its public URL");
  }
  const options = {
    saleorApiUrl: new URL("graphql/", shop.domain.url).href,
    manifestUrl: `${PUBLIC_BASE_URL}/api/manifest`,
    dashboardUrl: "http://saleor-dashboard/",
    storefrontUrl: E2E_STOREFRONT_URL,
    staff: { email: staffEmail, password: E2E_STAFF_PASSWORD },
    buyer: { email: buyerEmail, password: randomBytes(24).toString("base64url") },
  };
  const data = await seed(options, { isRemote: Boolean(SALEOR_PUBLIC_URL) });
  await writeFile(seedFile, JSON.stringify({ ...options, ...data }, null, 2), { mode: 0o600 });
  console.log(`Seeded the Saleor checkout fixtures. MONEI app active in Saleor (${data.appId}).`);
}

async function start() {
  const appOrigin = getRemoteAppOrigin();
  compose([
    "--env-file", ".env", "--env-file", "e2e/.env",
    "run", "-T", "--rm", "--no-deps", "-e", "E2E_APP_URL",
    "playwright", "node", "scripts/start.ts", "--check-monei",
  ]);

  const { publicBaseUrl, saleorPublicUrl, storefrontUrl } = await startTunnels(appOrigin);
  compose([
    "--file", "compose.yaml", "--file", "e2e/compose.override.yaml",
    ...generatedEnv,
    "up", "-d", "--wait", "--wait-timeout", "300",
    "saleor-api", "saleor-worker", "saleor-dashboard", "storefront", ...(appOrigin ? [] : ["app"]),
  ], {
    env: { ...process.env, SALEOR_DASHBOARD_API_URL: saleorPublicUrl ? `${saleorPublicUrl}graphql/` : saleorApi },
  });

  await Promise.all([
    waitForPublicUrl(`${publicBaseUrl}/api/manifest`, "app"),
    waitForPublicUrl(storefrontUrl, "storefront"),
    ...(saleorPublicUrl ? [waitForPublicUrl(`${saleorPublicUrl}.well-known/jwks.json`, "Saleor API")] : []),
  ]);

  const superuserSecret = randomBytes(24).toString("base64url");
  compose([
    "exec", "-T", "-e", "DJANGO_SUPERUSER_PASSWORD", "-e", "DJANGO_SUPERUSER_EMAIL",
    "saleor-api", "python", "manage.py", "createsuperuser", "--noinput", "--verbosity", "0",
  ], {
    env: { ...process.env, DJANGO_SUPERUSER_EMAIL: staffEmail, DJANGO_SUPERUSER_PASSWORD: superuserSecret },
  });

  if (saleorPublicUrl) {
    await saleorClient(`${saleorPublicUrl}graphql/`)("query SmokeHealth { __typename }");
    console.log("Saleor GraphQL and JWKS responded over the public HTTPS tunnel");
  }

  compose([
    ...generatedEnv, "--env-file", "e2e/.env",
    "run", "--rm", "--no-deps", "-T", "-e", "E2E_STAFF_PASSWORD", "-e", "E2E_STOREFRONT_URL",
    "-e", "MONEI_TEST_API_KEY", "-e", "PUBLIC_BASE_URL", "-e", "SALEOR_PUBLIC_URL",
    ...(appOrigin ? ["playwright", "node", "scripts/start.ts"] : ["app", "node", "e2e/scripts/start.ts"]),
    "--seed",
  ], {
    env: {
      ...process.env,
      MONEI_TEST_API_KEY: undefined,
      E2E_STAFF_PASSWORD: superuserSecret,
      E2E_STOREFRONT_URL: storefrontUrl,
      PUBLIC_BASE_URL: publicBaseUrl,
      SALEOR_PUBLIC_URL: saleorPublicUrl,
    },
  });
}

function getRemoteAppOrigin() {
  const value = process.env.E2E_APP_URL;
  if (!value) return undefined;
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || (value !== url.origin && value !== `${url.origin}/`)) {
    throw new Error("E2E_APP_URL must be an HTTPS origin");
  }
  return url.origin;
}

try {
  switch (process.argv[2]) {
    case "--check-monei":
      await checkMonei();
      break;
    case "--seed":
      await seedStack();
      break;
    default:
      await start();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Could not start the e2e stack");
  process.exitCode = 1;
}
