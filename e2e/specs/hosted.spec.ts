import { expect, test, type Page } from "@playwright/test";
import {
  approvePayPal,
  cardDetails,
  challenge,
  expectPaid,
  openCheckout,
  openHosted,
} from "./support/hosted.ts";

test.use({ trace: "off", video: "off", screenshot: "off", actionTimeout: 20_000 });

test("a slow image does not block the hosted payment page", async ({ page }) => {
  const storefront = "https://storefront.example.test";
  const paymentPage = "https://payment.example.test";
  await page.route(`${storefront}/`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<a role="button" href="${paymentPage}/">Pay with Card</a>`,
    }),
  );
  await page.route(`${paymentPage}/`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: '<h1>Pay by card</h1><img src="/slow.png">',
    }),
  );
  const slowImage = Promise.withResolvers<void>();
  await page.route(`${paymentPage}/slow.png`, async (route) => {
    await slowImage.promise;
    await route.abort();
  });

  try {
    await page.goto(storefront);
    await openHosted(page, "Card", storefront);
    await expect(page.getByRole("heading", { name: "Pay by card" })).toBeVisible();
  } finally {
    slowImage.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
});

async function payHostedBizum(page: Page, origin: string) {
  await openHosted(page, "Bizum", origin);
  await page.getByPlaceholder("Enter your phone number").fill("500000000");
  await page.getByRole("button", { name: /^pay\b/i }).click();
  await expectPaid(page);
}

test("a hosted card with 3DS charges the checkout and checkoutComplete creates the order", async ({
  page,
}) => {
  const origin = await openCheckout(page);
  await openHosted(page, "Card", origin);
  await cardDetails(page, "4444444444444406");
  await challenge(page, true);
  await expectPaid(page);
  await page.getByRole("button", { name: "Complete checkout" }).click();
  await expect(page.getByRole("heading", { name: "Order placed" })).toBeVisible();
});

test("a hosted Bizum payment with the sandbox phone charges the checkout", async ({ page }) => {
  const origin = await openCheckout(page, "bizum-product");
  await payHostedBizum(page, origin);
});

test.describe("PayPal sandbox", () => {
  test.describe.configure({ retries: process.env.CI ? 1 : 0 });

  test("a hosted PayPal payment charges the checkout", async ({ page }) => {
    const origin = await openCheckout(page);
    await openHosted(page, "PayPal", origin);
    await approvePayPal(page);
    await expectPaid(page);
  });
});

test("a failed 3DS challenge reports a charge failure and the buyer can retry", async ({
  page,
}) => {
  const origin = await openCheckout(page);
  await openHosted(page, "Card", origin);
  await cardDetails(page, "4444444444444406");
  await challenge(page, false);
  await expect(page.getByRole("status")).toHaveText("CHARGE_FAILURE", { timeout: 30_000 });
  await openHosted(page, "Card", origin);
  await cardDetails(page, "4444444444444406");
  await challenge(page, true);
  await expectPaid(page);
});

test("canceling on the hosted page leaves the checkout payable again", async ({ page }) => {
  const origin = await openCheckout(page, "bizum-product");
  await openHosted(page, "Card", origin);
  await page
    .getByRole("button", { name: /^(cancel|back to |return to )/i })
    .or(page.getByRole("link", { name: /^(cancel|back to |return to )/i }))
    .first()
    .click();
  await page.waitForURL((url) => url.origin === origin);
  // Both methods use the same checkout orderId at MONEI.
  await payHostedBizum(page, origin);
});
