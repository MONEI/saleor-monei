import { expect, type Page } from "@playwright/test";
import { readSeed } from "../../scripts/seed.ts";

export async function openCheckout(
  page: Page,
  product = "standard-product",
  channel = "eur-charge",
  quantity = 1,
) {
  const { storefrontUrl, variants } = await readSeed();
  const url = new URL(storefrontUrl);
  url.searchParams.set("channel", channel);
  url.searchParams.set("variant", variants[product]);
  if (quantity !== 1) url.searchParams.set("quantity", String(quantity));
  await page.goto(url.href);
  await page.getByRole("button", { name: "Continue to checkout" }).click();
  return url.origin;
}

export async function openHosted(page: Page, method: string, origin: string) {
  await Promise.all([
    page.waitForURL((url) => url.origin !== origin, { waitUntil: "commit", timeout: 30_000 }),
    page.getByRole("button", { name: `Pay with ${method}`, exact: true }).click(),
  ]);
}

export function waitForTransactionInitialize(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.ok() &&
      new URL(response.url()).pathname === "/graphql/" &&
      (response.request().postData()?.includes("MoneiInitializeTransaction") ?? false),
  );
}

export async function fillCard(page: Page, number: string) {
  const card = page.frameLocator('iframe[title="monei_card_input"]');
  await card.getByRole("textbox", { name: "Card number" }).fill(number);
  await card.getByRole("textbox", { name: /expiry date/i }).fill("1234");
  await card.getByRole("textbox", { name: "CVC" }).fill("123");
}

export async function submitOnsiteCard(page: Page, number: string, name: string) {
  await fillCard(page, number);
  await page.getByLabel("Name on Card").fill(name);
  await page.getByRole("button", { name: "Pay", exact: true }).click();
}

export async function answerOnsiteChallenge(page: Page, outcome: "Complete" | "Fail") {
  const button = page
    .frameLocator('iframe[title="monei_payment_modal"]')
    .frameLocator("iframe")
    .getByRole("button", { name: outcome, exact: true });
  await expect(button).toBeVisible({ timeout: 30_000 });
  await button.focus();
  await page.keyboard.press("Enter");
}

export async function cardDetails(page: Page, number: string) {
  await fillCard(page, number);
  await page.getByPlaceholder("Name on Card").fill("Test Buyer");
  await page.getByRole("button", { name: /^pay\b/i }).click();
}

export async function expectPaid(page: Page) {
  await expect(page.getByRole("status")).toHaveText("CHARGE_SUCCESS", { timeout: 30_000 });
  await expect(page.getByText("Charge status: FULL", { exact: true })).toBeVisible();
}

export async function approvePayPal(page: Page) {
  const { PAYPAL_SANDBOX_EMAIL: login, PAYPAL_SANDBOX_PASSWORD: secret } = process.env;
  if (!login || !secret) throw new Error("PAYPAL_SANDBOX_EMAIL and PAYPAL_SANDBOX_PASSWORD are required");
  await page.waitForURL((url) => url.hostname === "www.sandbox.paypal.com", {
    waitUntil: "commit",
  });
  const email = page.locator("input[name=login_email]");
  await email.fill(login);
  const next = page.getByRole("button", { name: "Next", exact: true });
  if (await next.isVisible()) {
    await email.press("Enter");
    await expect(next).toBeHidden();
  }
  const password = page.locator("input[name=login_password]");
  await password.fill(secret).catch(() => {
    throw new Error("Could not enter the published PayPal sandbox password.");
  });
  await page.getByRole("button", { name: "Log In", exact: true }).click();
  await page
    .getByRole("button", {
      name: /^(pay now|agree & pay|complete purchase|pagar ahora|completar compra)$/i,
    })
    .first()
    .click({ timeout: 30_000 });
}

export async function challenge(page: Page, approve: boolean) {
  await page
    .getByRole("button", { name: approve ? "Complete" : "Fail", exact: true })
    .click({ timeout: 30_000 });
}
