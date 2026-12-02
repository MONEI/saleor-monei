import { expect, test } from "@playwright/test";
import { createDashboardSession } from "./support/config-ui.ts";

test.use({
  // Full Chromium can treat the local Dashboard and its API as secure for this test.
  channel: "chromium",
  launchOptions: {
    args: [
      "--unsafely-treat-insecure-origin-as-secure=http://saleor-dashboard,http://saleor-api.saleor.test:8000",
    ],
  },
  trace: "off",
  video: "off",
  screenshot: "off",
});

test("the Connect popup reaches the broker without a Dashboard action acknowledgement", async ({
  browser,
}) => {
  const { context, appUrl } = await createDashboardSession(browser);
  try {
    await context.addInitScript((dashboardOrigin) => {
      if (window.parent === window) return;
      let shouldDropAcknowledgements = false;
      window.addEventListener(
        "test:drop-dashboard-acknowledgements",
        () => { shouldDropAcknowledgements = true; },
        { once: true },
      );
      window.addEventListener(
        "message",
        (event) => {
          if (
            shouldDropAcknowledgements &&
            event.source === window.parent &&
            event.origin === dashboardOrigin &&
            event.data?.type === "response"
          ) {
            event.stopImmediatePropagation();
          }
        },
        { capture: true },
      );
    }, appUrl.origin);

    await context.route("https://connect-broker.test/**", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<p role="status">Connect broker reached</p>',
      }),
    );

    const page = await context.newPage();
    await page.goto(appUrl.href);
    const app = page.frameLocator('iframe[data-test-id="app-frame"]');
    const heading = app.getByRole("heading", { name: "MONEI configuration", exact: true });
    await expect(heading).toBeVisible({ timeout: 60_000 });
    expect(await heading.evaluate(() => window.isSecureContext)).toBe(true);

    // Request the real Dashboard handshake after the app has rendered.
    await heading.evaluate((_, dashboardOrigin) => {
      window.parent.postMessage(
        { type: "notifyReady", payload: { actionId: crypto.randomUUID() } },
        dashboardOrigin,
      );
    }, appUrl.origin);

    const button = app
      .getByRole("group", { name: "E2E payments", exact: true })
      .getByRole("button", { name: "Connect with MONEI", exact: true });
    await expect(button).toBeVisible({ timeout: 60_000 });

    await button.evaluate(() => {
      window.dispatchEvent(new Event("test:drop-dashboard-acknowledgements"));
    });

    const [popup, begin] = await Promise.all([
      page.waitForEvent("popup"),
      context.waitForEvent(
        "response",
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/connect/begin",
      ),
      button.click(),
    ]);
    expect(begin.status()).toBe(200);
    await expect(popup.getByRole("status")).toHaveText("Connect broker reached", { timeout: 30_000 });
    await expect(popup).toHaveURL(/^https:\/\/connect-broker\.test\/integrations\/authorize\?/);
  } finally {
    await context.close();
  }
});
