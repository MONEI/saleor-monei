import { test } from "@playwright/test";
import { saveDashboardConfig } from "./support/config-ui.ts";
import { completeHostedCardByCallback } from "./support/hosted.ts";

test.use({ trace: "off", video: "off", screenshot: "off", actionTimeout: 20_000 });

test("the deployed app saves configuration and charges a hosted card by callback", async ({ browser, page }) => {
  test.setTimeout(300_000);
  const channel = "eur-charge";
  await test.step("Save the configuration and channel mapping in Saleor Dashboard", async () => {
    await saveDashboardConfig(browser, channel);
    console.log(`Dashboard configuration and ${channel} mapping persisted after reload (HTTP 204 for mapping).`);
  });
  await test.step("Complete a hosted card payment without the buyer return", async () => {
    const id = await completeHostedCardByCallback(page, channel, "CHARGE_SUCCESS");
    console.log(`Saleor recorded CHARGE_SUCCESS and placed the order (transaction ${id}).`);
  });
});
