import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { generatedDirectory } from "../scripts/compose.ts";
import { completeHostedCardByCallback } from "./support/hosted.ts";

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
    const id = await completeHostedCardByCallback(page, channel, event);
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
