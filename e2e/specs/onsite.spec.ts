import { Monei } from "@monei-js/node-sdk";
import { expect, test } from "@playwright/test";
import {
  answerOnsiteChallenge,
  approvePayPal,
  expectPaid,
  openCheckout,
  submitOnsiteCard,
  waitForTransactionInitialize,
} from "./support/hosted.ts";

test.use({ trace: "off", video: "off", screenshot: "off", actionTimeout: 20_000 });

async function getCardholderName(paymentId: string) {
  const key = process.env.MONEI_TEST_API_KEY;
  if (!key) throw new Error("The e2e container needs a MONEI test key.");
  try {
    const monei = new Monei(key, {
      accountId: process.env.MONEI_TEST_ACCOUNT_ID || undefined,
      timeout: 10_000,
    });
    const payment = await monei.payments.get(paymentId);
    return payment.paymentMethod?.card?.cardholderName;
  } catch {
    throw new Error("Could not read the test payment from MONEI.");
  }
}

test("an onsite card completes 3DS and MONEI records the entered cardholder name", async ({
  page,
}) => {
  await openCheckout(page);
  const [response] = await Promise.all([
    waitForTransactionInitialize(page),
    page.getByRole("button", { name: "Onsite Card", exact: true }).click(),
  ]);
  const paymentId = (await response.json()).data?.transactionInitialize?.data?.paymentId;
  if (typeof paymentId !== "string") throw new Error("Saleor did not return a MONEI payment ID.");

  await submitOnsiteCard(page, "4444444444444406", "ONSITE CARDHOLDER");
  await answerOnsiteChallenge(page, "Complete");

  await expectPaid(page);
  expect(await getCardholderName(paymentId)).toBe("ONSITE CARDHOLDER");
});

test("a declined onsite card reports failure and leaves the checkout payable", async ({ page }) => {
  await openCheckout(page);
  await page.getByRole("button", { name: "Onsite Card", exact: true }).click();
  await submitOnsiteCard(page, "4444444444444406", "TEST BUYER");
  await answerOnsiteChallenge(page, "Fail");

  await expect(page.getByRole("status")).toHaveText("CHARGE_FAILURE", { timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Onsite Card", exact: true })).toBeVisible();
});

test("an onsite Bizum payment charges the checkout", async ({ page }) => {
  await openCheckout(page, "bizum-product");
  await page.getByRole("button", { name: "Onsite Bizum", exact: true }).click();
  await page.frameLocator('iframe[title="monei_bizum_button"]').getByRole("button").click();
  const bizum = page.frameLocator('iframe[title="monei_bizum"]');
  await bizum.getByTestId("bizum-phone-input").fill("500000000");
  await bizum.getByTestId("bizum-pay-button").click();

  await expectPaid(page);
});

test.describe("PayPal sandbox", () => {
  test.describe.configure({ retries: process.env.CI ? 1 : 0 });

  test("an onsite PayPal payment charges the checkout after popup approval", async ({ page }) => {
    await openCheckout(page);
    await page.getByRole("button", { name: "Onsite PayPal", exact: true }).click();
    const paypal = page
      .frameLocator('iframe[name^="__zoid__paypal_buttons__"]')
      .locator('[data-funding-source="paypal"]');
    // The PayPal button can be visible before its SDK iframe finishes loading.
    await expect
      .poll(() => paypal.evaluate((button) => button.ownerDocument.readyState))
      .toBe("complete");
    const [popup] = await Promise.all([page.waitForEvent("popup"), paypal.click()]);
    await approvePayPal(popup);

    await expectPaid(page);
  });
});

test("the onsite wallet renders the payment request button without a page error", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.name));
  await openCheckout(page);
  // Chromium uses Google Pay in the shared Apple Pay and Google Pay widget.
  await page.getByRole("button", { name: "Onsite Google Pay", exact: true }).click();
  const wallet = page.frameLocator('iframe[title="monei_payment_request"]');
  await expect(wallet.getByRole("button").first()).toBeVisible({ timeout: 30_000 });
  expect(errors).toEqual([]);
});
