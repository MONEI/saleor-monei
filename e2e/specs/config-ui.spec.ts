import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { loginSession } from "../scripts/saleor.ts";
import { readSeed } from "../scripts/seed.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });

test("a manual configuration and channel mapping survive a dashboard reload", async ({
  browser,
}) => {
  const { saleorApiUrl, dashboardUrl, staff, appId } = await readSeed();
  const key = process.env.MONEI_TEST_API_KEY;
  if (!key) throw new Error("MONEI_TEST_API_KEY is required");

  const { refreshToken } = await loginSession(saleorApiUrl, staff);
  if (!refreshToken) throw new Error("Saleor login did not return a refresh token");

  const context = await browser.newContext({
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
    const page = await context.newPage();
    await page.goto(
      new URL(`/dashboard/extensions/app/${encodeURIComponent(appId)}`, dashboardUrl).href,
    );
    const app = page.frameLocator('iframe[data-test-id="app-frame"]');
    await app.getByRole("button", { name: "Add configuration" }).click({ timeout: 60_000 });
    const name = `Dashboard test payments ${randomUUID().slice(0, 8)}`;
    await app.getByLabel("Configuration name").fill(name);
    await app.getByLabel("Order ID prefix").fill("CFG-");
    await app
      .getByLabel("MONEI API key")
      .evaluate((input: HTMLInputElement, value) => {
        input.value = value;
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, key)
      .catch(() => {
        throw new Error("Could not enter the API key in the configuration form");
      });
    await app.getByRole("button", { name: "Save configuration" }).click();
    await expect(app.getByRole("heading", { name })).toBeVisible({ timeout: 15_000 });

    const channel = app.getByRole("combobox", { name: "eur-config-ui", exact: true });
    const mappingSaved = page.waitForResponse(
      (response) =>
        response.request().method() === "PUT" &&
        new URL(response.url()).pathname.endsWith("/api/config/channels"),
    );
    await channel.selectOption({ label: name });
    expect((await mappingSaved).status()).toBe(204);

    await page.reload();
    await expect(channel.locator("option:checked")).toHaveText(name, { timeout: 30_000 });

    // The dashboard's iframe sandbox disables native confirmation dialogs.
    const config = app.getByRole("group", { name, exact: true });
    await config.getByRole("button", { name: "Delete", exact: true }).click();
    await config.getByRole("button", { name: "Confirm deletion" }).click();
    await expect(config).toHaveCount(0);
  } finally {
    await context.close();
  }
});
