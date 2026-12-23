import { GetCommand } from "@aws-sdk/lib-dynamodb";
import nock from "nock";
import { expect, it, vi } from "vitest";
import { createSaleorApp } from "../../src/saleor/app.ts";
import { createSaleorWebhookSigner } from "../support/saleor.ts";
import { appId, saleorApiUrl, shop, useWebhookServer } from "./webhookServer.ts";

const { register, request, table, webhook } = useWebhookServer();
const gatewayPath = "/api/webhooks/payment-gateway-initialize-session";
const gatewayEvent = "PAYMENT_GATEWAY_INITIALIZE_SESSION";
const gatewayPayload = {
  recipient: { id: appId },
  version: "3.23.50",
  sourceObject: { channel: { id: "channel", currencyCode: "EUR" } },
};

it.each([
  "payment-gateway-initialize-session",
  "transaction-initialize-session",
  "transaction-process-session",
  "transaction-charge-requested",
  "transaction-cancelation-requested",
  "transaction-refund-requested",
  "list-stored-payment-methods",
  "stored-payment-method-delete-requested",
  "customer-deleted",
  "account-deleted",
])("%s verifies the signature and matches the recipient to the registered app", async (event) => {
  expect((await webhook(event, {}, false)).status).toBe(400);
  const wrongRecipient = await webhook(event, { recipient: { id: "another-installation" } });
  expect(wrongRecipient.status).toBe(403);
  expect(await wrongRecipient.text()).toContain("recipient does not match");
});

it("rejects a replacement instance's webhook even when it publishes its signing key", async () => {
  const signer = await createSaleorWebhookSigner(saleorApiUrl);
  const replacement = nock(shop).get("/.well-known/jwks.json").reply(200, signer.jwks);
  expect(
    (await request(gatewayPath, await signer.request(gatewayEvent, gatewayPayload))).status,
  ).toBe(401);
  expect(replacement.isDone()).toBe(false);
});

it("keeps a completed registration when verification has already read the old APL entry", async () => {
  const signer = await createSaleorWebhookSigner(saleorApiUrl);
  nock(shop).get("/.well-known/jwks.json").reply(200, signer.jwks);
  const loaded = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const client = table.getDocumentClient();
  const send = client.send.bind(client);
  let paused = false;
  const storage = vi.spyOn(client, "send").mockImplementation(async (command) => {
    const result = await send(command);
    if (!paused && command instanceof GetCommand && command.input.Key?.SK === "APL") {
      paused = true;
      loaded.resolve();
      await resume.promise;
    }
    return result;
  });

  const pending = request(gatewayPath, await signer.request(gatewayEvent, gatewayPayload));
  const newAppId = "registered-while-verifying";
  try {
    await Promise.race([
      loaded.promise,
      pending.then(() => {
        throw new Error("Webhook did not read the APL entry");
      }),
    ]);
    await register(newAppId);
  } finally {
    resume.resolve();
    await pending;
    storage.mockRestore();
  }
  try {
    expect((await createSaleorApp(table).apl.get(saleorApiUrl))?.appId).toBe(newAppId);
  } finally {
    await register();
  }
});

const oversized = "x".repeat(2_000);
const customer = { id: "customer", dateJoined: "2026-01-01T00:00:00Z" };
const amounts = { chargedAmount: { amount: 0 } };
const action = { actionType: "CHARGE", amount: 18, currency: "EUR" };
const sessionData = { method: "card", flow: "hosted", returnUrl: "https://shop.example.test/return" };

it.each([
  ["payment-gateway-initialize-session", { sourceObject: { channel: { id: oversized, currencyCode: "EUR" } } }, 200],
  [
    "transaction-initialize-session",
    {
      action,
      data: sessionData,
      transaction: { id: oversized, ...amounts },
      sourceObject: { __typename: "Checkout", id: "checkout", channel: { id: "channel", slug: "channel" } },
    },
    200,
  ],
  [
    "transaction-initialize-session",
    {
      action,
      data: sessionData,
      transaction: { id: "transaction", ...amounts },
      sourceObject: { __typename: "Checkout", id: "checkout", channel: { id: oversized, slug: "channel" } },
    },
    200,
  ],
  ["transaction-process-session", { action, transaction: { id: oversized, ...amounts } }, 200],
  ["transaction-charge-requested", { action, transaction: { id: oversized } }, 200],
  ["transaction-cancelation-requested", { action, transaction: { id: oversized } }, 200],
  [
    "transaction-refund-requested",
    { action, transaction: { id: oversized }, idempotencyKey: "refund" },
    200,
  ],
  ["list-stored-payment-methods", { user: customer, channel: { id: oversized } }, 200],
  [
    "stored-payment-method-delete-requested",
    { user: customer, channel: { id: oversized }, paymentMethodId: "card" },
    200,
  ],
  ["customer-deleted", { user: { ...customer, id: oversized } }, 204],
  ["account-deleted", { user: { ...customer, id: oversized } }, 204],
])("%s refuses an ID too long for a DynamoDB key without an error", async (event, payload, status) => {
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  expect((await webhook(event, payload)).status).toBe(status);
  expect(logs).not.toHaveBeenCalled();
});

it("rejects a non-ASCII API URL too long for a DynamoDB key", async () => {
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  const signer = await createSaleorWebhookSigner(saleorApiUrl);
  const init = await signer.request(gatewayEvent, gatewayPayload);
  const headers = new Headers(init.headers);
  headers.set("saleor-api-url", `${saleorApiUrl}${"é".repeat(1_500)}`);
  expect((await request(gatewayPath, { ...init, headers })).status).toBe(400);
  expect(logs).not.toHaveBeenCalled();
});
