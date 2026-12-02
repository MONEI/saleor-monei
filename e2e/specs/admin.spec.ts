import { setTimeout } from "node:timers/promises";
import { Monei } from "@monei-js/node-sdk";
import { expect, test, type Page } from "@playwright/test";
import {
  loginSession,
  requireMutationSuccess,
  saleorClient,
  saleorMutation,
} from "../scripts/saleor.ts";
import { readSeed } from "../scripts/seed.ts";
import { cardDetails, challenge, openCheckout, openHosted } from "./support/hosted.ts";

test.use({ trace: "off", video: "off", screenshot: "off", actionTimeout: 20_000 });

type Id = { id: string };
type Money = { amount: number };
type Refund = Id & { status: string };
type GraphQL = ReturnType<typeof saleorClient>;
type Order = Id & {
  lines: Id[];
  grantedRefunds: Refund[];
};
type Transaction = {
  pspReference: string;
  order: Order | null;
  authorizedAmount: Money;
  canceledAmount: Money;
  chargedAmount: Money;
  refundedAmount: Money;
};

async function admin() {
  const { saleorApiUrl, dashboardUrl, staff } = await readSeed();
  const { token, refreshToken } = await loginSession(saleorApiUrl, staff);
  return { graphql: saleorClient(saleorApiUrl, token), dashboardUrl, refreshToken };
}

async function transaction(graphql: GraphQL, id: string) {
  const result = await graphql<{ transaction: Transaction | null }>(
    `
      query AdminTransaction($id: ID!) {
        transaction(id: $id) {
          pspReference
          order {
            id
            lines {
              id
            }
            grantedRefunds {
              id
              status
            }
          }
          authorizedAmount {
            amount
          }
          canceledAmount {
            amount
          }
          chargedAmount {
            amount
          }
          refundedAmount {
            amount
          }
        }
      }
    `,
    { id },
  );
  if (!result.transaction) throw new Error("Saleor did not return the transaction");
  return result.transaction;
}

async function placeOrder(page: Page, graphql: GraphQL, channel: string, quantity = 1) {
  const origin = await openCheckout(page, "standard-product", channel, quantity);
  await expect(page.getByRole("button", { name: "Pay with Card", exact: true })).toBeVisible();
  const checkoutId = new URL(page.url()).searchParams.get("checkout");
  if (!checkoutId) throw new Error("Saleor did not create a checkout");
  await openHosted(page, "Card", origin);
  const { checkout } = await graphql<{ checkout: { transactions: Id[] } | null }>(
    `
      query AdminCheckout($id: ID!) {
        checkout(id: $id) {
          transactions {
            id
          }
        }
      }
    `,
    { id: checkoutId },
  );
  const id = checkout?.transactions[0]?.id;
  if (!id) throw new Error("Saleor did not initialize a transaction");

  await cardDetails(page, "4444444444444406");
  await challenge(page, true);
  const expectedResult = channel === "eur-authorize" ? "AUTHORIZATION_SUCCESS" : "CHARGE_SUCCESS";
  await expect(page.getByRole("status")).toHaveText(expectedResult, { timeout: 30_000 });
  await page.getByRole("button", { name: "Complete checkout" }).click();
  await expect
    .poll(async () => Boolean((await transaction(graphql, id)).order), {
      timeout: 75_000,
    })
    .toBe(true);

  const { order, pspReference } = await transaction(graphql, id);
  if (!order || !pspReference) throw new Error("Saleor did not record the payment on the order");
  return { id, order, paymentId: pspReference };
}

async function getPayment(paymentId: string) {
  const key = process.env.MONEI_TEST_API_KEY;
  if (!key) throw new Error("The e2e container needs a MONEI test key.");
  try {
    const monei = new Monei(key, {
      accountId: process.env.MONEI_TEST_ACCOUNT_ID || undefined,
      timeout: 10_000,
    });
    const { status, refundedAmount, lastRefundAmount } = await monei.payments.get(paymentId);
    return { status, refundedAmount, lastRefundAmount };
  } catch {
    throw new Error("Could not read the test payment from MONEI.");
  }
}

async function requestAction(graphql: GraphQL, id: string, action: "CHARGE" | "CANCEL" | "REFUND") {
  const { transactionRequestAction } = await graphql<{
    transactionRequestAction: { errors: { code: string; field: string | null }[] };
  }>(
    `
      mutation AdminPaymentAction($id: ID!, $action: TransactionActionEnum!) {
        transactionRequestAction(id: $id, actionType: $action) {
          errors {
            code
            field
          }
        }
      }
    `,
    { id, action },
  );
  requireMutationSuccess("transactionRequestAction", transactionRequestAction);
}

for (const { action, status, charged, canceled } of [
  { action: "CHARGE", status: "SUCCEEDED", charged: 18, canceled: 0 },
  { action: "CANCEL", status: "CANCELED", charged: 0, canceled: 18 },
] as const) {
  test(`Saleor can ${action.toLowerCase()} a MONEI card authorization`, async ({ page }) => {
    const { graphql } = await admin();
    const { id, paymentId } = await placeOrder(page, graphql, "eur-authorize");
    expect(await getPayment(paymentId)).toMatchObject({ status: "AUTHORIZED" });
    await requestAction(graphql, id, action);
    await expect.poll(() => getPayment(paymentId), { timeout: 30_000 }).toMatchObject({ status });
    await expect
      .poll(() => transaction(graphql, id), { timeout: 30_000 })
      .toMatchObject({
        authorizedAmount: { amount: 0 },
        chargedAmount: { amount: charged },
        canceledAmount: { amount: canceled },
      });
  });
}

test("the dashboard settles a granted refund and a second equal refund returns the balance", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const { graphql, dashboardUrl, refreshToken } = await admin();
  const { id, order, paymentId } = await placeOrder(page, graphql, "eur-charge", 2);
  const { grantedRefund } = await saleorMutation(graphql)<{ grantedRefund: Refund }>(
    "orderGrantRefundCreate",
    "OrderGrantRefundCreateInput",
    { transactionId: id, lines: [{ id: order.lines[0].id, quantity: 1 }] },
    "grantedRefund { id status }",
    order.id,
  );
  expect(grantedRefund.status).toBe("NONE");
  if (!refreshToken) throw new Error("Saleor login did not return a refresh token");

  const dashboard = await browser.newContext({
    storageState: {
      cookies: [],
      origins: [
        {
          origin: new URL(dashboardUrl).origin,
          localStorage: [{ name: "_saleorRefreshToken", value: refreshToken }],
        },
      ],
    },
  });
  try {
    const dashboardPage = await dashboard.newPage();
    await dashboardPage.goto(
      new URL(
        `/dashboard/orders/${encodeURIComponent(order.id)}/refund/${encodeURIComponent(grantedRefund.id)}`,
        dashboardUrl,
      ).href,
    );
    const transfer = dashboardPage.waitForResponse(
      (response) =>
        response.ok() &&
        new URL(response.url()).pathname === "/graphql/" &&
        (response.request().postData()?.includes("transactionRequestRefundForGrantedRefund") ??
          false),
    );
    await dashboardPage
      .getByRole("button", { name: "Transfer funds", exact: true })
      .click({ timeout: 60_000 });
    const { data } = await (await transfer).json();
    expect(data?.transactionRequestRefundForGrantedRefund?.errors).toEqual([]);
  } finally {
    await dashboard.close();
  }

  await expect
    .poll(
      async () => {
        const current = await transaction(graphql, id);
        return current.order?.grantedRefunds.find((refund) => refund.id === grantedRefund.id)
          ?.status;
      },
      { timeout: 30_000 },
    )
    .toBe("SUCCESS");
  await expect
    .poll(() => getPayment(paymentId), { timeout: 30_000 })
    .toEqual({
      status: "PARTIALLY_REFUNDED",
      refundedAmount: 1800,
      lastRefundAmount: 1800,
    });

  // MONEI deduplicates equal refunds on the same payment within three seconds.
  await setTimeout(4_000);
  await requestAction(graphql, id, "REFUND");
  await expect
    .poll(() => getPayment(paymentId), { timeout: 30_000 })
    .toEqual({
      status: "REFUNDED",
      refundedAmount: 3600,
      lastRefundAmount: 1800,
    });
  await expect
    .poll(() => transaction(graphql, id), { timeout: 30_000 })
    .toMatchObject({
      refundedAmount: { amount: 36 },
      chargedAmount: { amount: 0 },
    });
});
