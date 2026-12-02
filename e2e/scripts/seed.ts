import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import { createSecrets } from "../../service/src/crypto/secrets.ts";
import { createChannels } from "../../service/src/db/channels.ts";
import { createConfigs } from "../../service/src/db/configs.ts";
import { getInstallationId } from "../../service/src/db/installations.ts";
import { createTable } from "../../service/src/db/table.ts";
import { readEnv } from "../../service/src/env.ts";
import { verifyManualKey } from "../../service/src/monei/manualCredential.ts";
import { APP_IDENTIFIER, createSaleorApp } from "../../service/src/saleor/app.ts";
import { generatedDirectory } from "./compose.ts";
import { loginSession, saleorClient, saleorMutation } from "./saleor.ts";

const channels = {
  "eur-charge": "CHARGE",
  "eur-authorize": "AUTHORIZATION",
  "eur-config-ui": "CHARGE",
} as const;

const address = {
  streetAddress1: "Calle Mayor 1",
  city: "Madrid",
  countryArea: "Madrid",
  postalCode: "28013",
  country: "ES",
};

type Id = { id: string };
type Channel = Id & { slug: string; taxConfiguration: Id };
type Credentials = Parameters<typeof loginSession>[1];

type SeedOptions = {
  saleorApiUrl: string;
  manifestUrl: string;
  dashboardUrl: string;
  storefrontUrl: string;
  staff: Credentials;
  buyer: Credentials;
};

export type SeedData = SeedOptions & Awaited<ReturnType<typeof seed>>;
export const seedFile = new URL("seed.json", generatedDirectory);
export const buyerEmail = "buyer@example.test";

export async function readSeed(): Promise<SeedData> {
  return JSON.parse(await readFile(seedFile, "utf8")) as SeedData;
}

export async function seed(
  { saleorApiUrl, manifestUrl, staff, buyer }: SeedOptions,
  { isRemote }: { isRemote: boolean },
) {
  const graphql = saleorClient(saleorApiUrl, (await loginSession(saleorApiUrl, staff)).token);
  const mutate = saleorMutation(graphql);

  const { warehouse } = await mutate<{ warehouse: Id }>(
    "createWarehouse",
    "WarehouseCreateInput",
    { name: "E2E warehouse", address },
    "warehouse { id }",
  );

  const createdChannels: Channel[] = [];
  for (const [slug, flow] of Object.entries(channels)) {
    const { channel } = await mutate<{ channel: Channel }>(
      "channelCreate",
      "ChannelCreateInput",
      {
        name: slug,
        slug,
        isActive: true,
        currencyCode: "EUR",
        defaultCountry: "ES",
        addWarehouses: [warehouse.id],
        checkoutSettings: { automaticCompletion: { enabled: true, delay: 0 } },
        paymentSettings: { defaultTransactionFlowStrategy: flow },
      },
      "channel { id slug taxConfiguration { id } }",
    );
    await mutate(
      "taxConfigurationUpdate",
      "TaxConfigurationUpdateInput",
      { chargeTaxes: false },
      "",
      channel.taxConfiguration.id,
    );
    createdChannels.push(channel);
  }

  const channelIds = createdChannels.map(({ id }) => id);
  const { shippingZone } = await mutate<{ shippingZone: Id }>(
    "shippingZoneCreate",
    "ShippingZoneCreateInput",
    {
      name: "Spain",
      countries: ["ES"],
      addWarehouses: [warehouse.id],
      addChannels: channelIds,
    },
    "shippingZone { id }",
  );
  const { shippingMethod } = await mutate<{ shippingMethod: Id }>(
    "shippingPriceCreate",
    "ShippingPriceInput",
    { name: "Free delivery", type: "PRICE", shippingZone: shippingZone.id },
    "shippingMethod { id }",
  );
  await mutate(
    "shippingMethodChannelListingUpdate",
    "ShippingMethodChannelListingInput",
    { addChannels: channelIds.map((channelId) => ({ channelId, price: "0.00" })) },
    "",
    shippingMethod.id,
  );

  const { productType } = await mutate<{ productType: Id }>(
    "productTypeCreate",
    "ProductTypeInput",
    { name: "E2E products", isShippingRequired: true },
    "productType { id }",
  );
  const { category } = await mutate<{ category: Id }>(
    "categoryCreate",
    "CategoryInput",
    { name: "E2E products" },
    "category { id }",
  );
  const variants: Record<string, string> = {};
  for (const { slug, price } of [
    { slug: "standard-product", price: "18.00" },
    { slug: "bizum-product", price: "4.00" },
  ]) {
    const { product } = await mutate<{ product: Id }>(
      "productCreate",
      "ProductCreateInput",
      { name: slug, slug, productType: productType.id, category: category.id },
      "product { id }",
    );
    await mutate(
      "productChannelListingUpdate",
      "ProductChannelListingUpdateInput",
      {
        updateChannels: channelIds.map((channelId) => ({
          channelId,
          isPublished: true,
          isAvailableForPurchase: true,
          visibleInListings: true,
        })),
      },
      "",
      product.id,
    );
    const { productVariant } = await mutate<{ productVariant: Id }>(
      "productVariantCreate",
      "ProductVariantCreateInput",
      { product: product.id, sku: slug, attributes: [], trackInventory: false },
      "productVariant { id }",
    );
    await mutate(
      "productVariantChannelListingUpdate",
      "[ProductVariantChannelListingAddInput!]",
      channelIds.map((channelId) => ({ channelId, price })),
      "",
      productVariant.id,
    );
    variants[slug] = productVariant.id;
  }

  await mutate("shopSettingsUpdate", "ShopSettingsInput", { enableAccountConfirmationByEmail: false }, "");
  const { user } = await saleorMutation(saleorClient(saleorApiUrl))<{ user: Id }>(
    "accountRegister",
    "AccountRegisterInput",
    { ...buyer, channel: "eur-charge" },
    "user { id }",
  );

  const { appInstallation } = await mutate<{ appInstallation: Id }>(
    "appInstall",
    "AppInstallInput",
    { appName: "MONEI", manifestUrl, permissions: ["HANDLE_PAYMENTS", "MANAGE_USERS"] },
    "appInstallation { id }",
  );
  await waitForInstallation(graphql, appInstallation.id);

  const { apps } = await graphql<{
    apps: { edges: { node: { id: string; identifier: string; isActive: boolean } }[] };
  }>("query InstalledApps { apps(first: 10) { edges { node { id identifier isActive } } } }");
  const app = apps.edges.find(({ node }) => node.identifier === APP_IDENTIFIER && node.isActive)?.node;
  if (!app) throw new Error("The MONEI app is not active in Saleor");

  const channelMap = Object.fromEntries(createdChannels.map(({ slug, id }) => [slug, id]));
  if (!isRemote) {
    await seedPaymentConfig(saleorApiUrl, app.id, [channelMap["eur-charge"], channelMap["eur-authorize"]]);
  }

  return {
    appId: app.id,
    channels: channelMap,
    variants,
    warehouseId: warehouse.id,
    shippingMethodTypeId: shippingMethod.id,
    buyerId: user.id,
  };
}

async function seedPaymentConfig(saleorApiUrl: string, appId: string, channelIds: string[]) {
  const env = readEnv();
  const key = process.env.MONEI_TEST_API_KEY;
  if (env.STAGE !== "local" || !env.DYNAMODB_ENDPOINT || !key) {
    throw new Error("Payment fixtures require DynamoDB Local and a MONEI test key");
  }

  const accountId = await verifyManualKey(key, "test");
  const table = createTable(env);
  try {
    const auth = await createSaleorApp(table).apl.get(saleorApiUrl);
    if (auth?.appId !== appId) throw new Error("The active app has no matching registration");

    const installationId = getInstallationId(saleorApiUrl);
    const configId = randomUUID();
    const configs = createConfigs(table);
    await configs.create(installationId, configId, {
      name: "E2E payments",
      mode: "test",
      credentials: { test: { accountId, key: await createSecrets(env).encrypt(key) } },
      methods: ["card", "bizum", "paypal", "applePay", "googlePay"],
      orderIdPrefix: "",
    });
    const mappings = createChannels(table, configs);
    for (const channelId of channelIds) {
      await mappings.set(installationId, channelId, configId);
    }
  } finally {
    table.getDocumentClient().destroy();
  }
}

async function waitForInstallation(graphql: ReturnType<typeof saleorClient>, id: string) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const { appsInstallations } = await graphql<{
      appsInstallations: { id: string; status: string }[];
    }>("query InstallationJobs { appsInstallations { id status } }");
    const job = appsInstallations.find((installation) => installation.id === id);
    // Saleor deletes a successful installation job from the queue.
    if (!job || job.status === "SUCCESS") return;
    if (job.status !== "PENDING") {
      throw new Error(`The Saleor app installation ended with status ${job.status}`);
    }
    await setTimeout(1_000);
  }
  throw new Error("Timed out waiting for the Saleor app installation");
}
