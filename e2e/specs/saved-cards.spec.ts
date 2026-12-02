import { randomBytes, randomUUID } from "node:crypto";
import { ApiException, Monei } from "@monei-js/node-sdk";
import { expect, test } from "@playwright/test";
import { createCustomers } from "../../service/src/db/customers.ts";
import { getInstallationId } from "../../service/src/db/installations.ts";
import { createTable } from "../../service/src/db/table.ts";
import {
  loginSession,
  requireMutationSuccess,
  saleorClient,
  saleorMutation,
} from "../scripts/saleor.ts";
import { readSeed } from "../scripts/seed.ts";
import {
  answerOnsiteChallenge,
  expectPaid,
  openCheckout,
  submitOnsiteCard,
  waitForTransactionInitialize,
} from "./support/hosted.ts";

test.use({ trace: "off", video: "off", screenshot: "off", actionTimeout: 20_000 });

let buyerId: string | undefined;
let moneiCustomerId: string | undefined;

function sandbox() {
  const key = process.env.MONEI_TEST_API_KEY;
  if (!key) throw new Error("The e2e container needs a MONEI test key.");
  return new Monei(key, {
    accountId: process.env.MONEI_TEST_ACCOUNT_ID || undefined,
    userAgent: "MONEI/Saleor/e2e",
    timeout: 10_000,
  });
}

async function linkedCustomerId(saleorApiUrl: string, userId: string) {
  const table = createTable({
    STAGE: "local",
    AWS_REGION: "eu-west-1",
    DYNAMODB_ENDPOINT: "http://dynamodb-local:8000",
  });
  try {
    const rows = await createCustomers(table).list(getInstallationId(saleorApiUrl), userId);
    return rows.find(({ mode }) => mode === "test")?.moneiCustomerId;
  } finally {
    table.getDocumentClient().destroy();
  }
}

test.afterAll(async () => {
  if (!buyerId) return;
  const { saleorApiUrl } = await readSeed();
  const id = moneiCustomerId ?? (await linkedCustomerId(saleorApiUrl, buyerId));
  if (!id) return;
  try {
    await sandbox().customers.delete(id);
  } catch (error) {
    if (!(error instanceof ApiException) || error.statusCode !== 404) {
      throw new Error("Could not clean up the saved-cards sandbox customer.");
    }
  }
});

test("a buyer saves a card with 3DS, pays again with it, and erases the card and customer", async ({
  page,
}) => {
  const { saleorApiUrl, staff, storefrontUrl } = await readSeed();
  const buyer = {
    email: `saved-cards-${randomUUID()}@example.test`,
    password: randomBytes(24).toString("base64url"),
  };
  await saleorMutation(saleorClient(saleorApiUrl))(
    "accountRegister",
    "AccountRegisterInput",
    { ...buyer, channel: "eur-charge" },
    "",
  );
  const { token } = await loginSession(saleorApiUrl, buyer);
  const buyerGraphql = saleorClient(saleorApiUrl, token);
  const { me } = await buyerGraphql<{ me: { id: string } | null }>(
    "query SavedCardsBuyer { me { id } }",
  );
  if (!me?.id) throw new Error("Saleor did not identify the signed-in buyer.");
  buyerId = me.id;
  await page.addInitScript(
    ({ origin, token }) => {
      if (location.origin === origin) sessionStorage.setItem("saleorBuyer", token);
    },
    { origin: new URL(storefrontUrl).origin, token },
  );

  await openCheckout(page);
  await page.getByRole("button", { name: "Save card and pay", exact: true }).click();
  await submitOnsiteCard(page, "4444444444444406", "TEST BUYER");
  await answerOnsiteChallenge(page, "Complete");
  await expectPaid(page);
  moneiCustomerId = await linkedCustomerId(saleorApiUrl, buyerId);
  if (!moneiCustomerId) throw new Error("The paid checkout did not link its buyer.");
  const customerId = moneiCustomerId;
  const monei = sandbox();

  await openCheckout(page);
  await expect(page.getByRole("button", { name: "Save card and pay", exact: true })).toBeVisible();
  const checkoutId = new URL(page.url()).searchParams.get("checkout");
  if (!checkoutId) throw new Error("Saleor did not create the saved-card checkout.");
  await expect
    .poll(
      async () => {
        const { checkout } = await buyerGraphql<{
          checkout: { storedPaymentMethods: { name: string }[] } | null;
        }>("query BuyerCards($id: ID!) { checkout(id: $id) { storedPaymentMethods { name } } }", {
          id: checkoutId,
        });
        return checkout?.storedPaymentMethods.map(({ name }) => name);
      },
      { timeout: 30_000 },
    )
    .toEqual([expect.stringMatching(/•••• 4406$/)]);

  await page.reload();
  const [response] = await Promise.all([
    waitForTransactionInitialize(page),
    page.getByRole("button", { name: /^Pay with .+ •••• 4406$/ }).click(),
  ]);
  const result = (await response.json()).data?.transactionInitialize?.transactionEvent?.type;
  expect(result).toBe("CHARGE_SUCCESS");
  await expectPaid(page);

  await openCheckout(page);
  await page.getByRole("button", { name: /^Delete .+ •••• 4406$/ }).click();
  await expect(page.getByRole("status")).toHaveText("Saved card deleted");
  await expect
    .poll(async () => {
      try {
        return (await monei.customers.listPaymentMethods(customerId)).length;
      } catch {
        throw new Error("Could not read the saved-cards sandbox customer.");
      }
    })
    .toBe(0);

  const staffGraphql = saleorClient(saleorApiUrl, (await loginSession(saleorApiUrl, staff)).token);
  const { customerDelete } = await staffGraphql<{
    customerDelete: { errors: { code: string; field: string | null }[] };
  }>(
    "mutation DeleteSavedCardsBuyer($id: ID!) { customerDelete(id: $id) { errors { code field } } }",
    { id: buyerId },
  );
  requireMutationSuccess("customerDelete", customerDelete);
  await expect
    .poll(
      async () => {
        try {
          await monei.customers.get(customerId);
          return 200;
        } catch (error) {
          if (error instanceof ApiException) return error.statusCode;
          throw new Error("Could not check whether the saved-cards sandbox customer was deleted.");
        }
      },
      { timeout: 30_000 },
    )
    .toBe(404);
});
