import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { generatedDirectory } from "../scripts/compose.ts";
import { loginSession, saleorClient } from "../scripts/saleor.ts";
import { readSeed } from "../scripts/seed.ts";
import { cardDetails, challenge, openCheckout, openHosted } from "./support/hosted.ts";

test.use({ trace: "off", video: "off", screenshot: "off", actionTimeout: 20_000 });

const appLog = new URL("app.log", generatedDirectory);
const cases = [
  { channel: "eur-charge", event: "CHARGE_SUCCESS" },
  { channel: "eur-authorize", event: "AUTHORIZATION_SUCCESS" },
];

for (const { channel, event } of cases) {
  test(`a verified ${event} callback completes the checkout when the buyer never returns`, async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const { saleorApiUrl, staff } = await readSeed();
    const graphql = saleorClient(saleorApiUrl, (await loginSession(saleorApiUrl, staff)).token);
    const origin = await openCheckout(page, "standard-product", channel);
    await expect(page.getByRole("button", { name: "Pay with Card", exact: true })).toBeVisible();
    const checkoutId = new URL(page.url()).searchParams.get("checkout");
    if (!checkoutId) throw new Error("Saleor did not create a checkout");

    let returnBlocked = false;
    await page.route(
      (url) => url.origin === origin && url.searchParams.get("checkout") === checkoutId,
      async (route) => {
        returnBlocked = true;
        await route.abort();
      },
    );
    await openHosted(page, "Card", origin);
    const { checkout } = await graphql<{
      checkout: { transactions: { id: string }[] | null } | null;
    }>(
      `
        query CallbackCheckout($id: ID!) {
          checkout(id: $id) {
            transactions {
              id
            }
          }
        }
      `,
      { id: checkoutId },
    );
    const id = checkout?.transactions?.[0]?.id;
    if (!id) throw new Error("Saleor did not initialize a transaction");

    await cardDetails(page, "4444444444444406");
    await challenge(page, true);
    await expect.poll(() => returnBlocked, { timeout: 30_000 }).toBe(true);

    await expect
      .poll(
        async () => {
          const { transaction } = await graphql<{
            transaction: { events: { type: string }[]; order: { id: string } | null } | null;
          }>(
            `
              query CallbackCompletion($id: ID!) {
                transaction(id: $id) {
                  events {
                    type
                  }
                  order {
                    id
                  }
                }
              }
            `,
            { id },
          );
          return {
            hasSuccessfulEvent: transaction?.events.some(({ type }) => type === event) ?? false,
            hasOrder: Boolean(transaction?.order?.id),
          };
        },
        { timeout: 120_000, intervals: [1_000, 3_000] },
      )
      .toEqual({
        hasSuccessfulEvent: true,
        hasOrder: true,
      });

    const logs = await readFile(appLog, "utf8");
    expect(
      logs.split("\n").some((line) => {
        if (!line.startsWith("{") || !line.includes('"event":"callback_event_reported"'))
          return false;
        const callback = JSON.parse(line);
        return callback.saleorTransactionId === id && callback.signature === "verified";
      }),
    ).toBe(true);
  });
}
