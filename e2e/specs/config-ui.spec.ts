import { test } from "@playwright/test";
import { saveDashboardConfig } from "./support/config-ui.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });

test("a manual configuration and channel mapping survive a dashboard reload", async ({
  browser,
}) => {
  await saveDashboardConfig(browser, "eur-config-ui", { shouldDelete: true });
});
