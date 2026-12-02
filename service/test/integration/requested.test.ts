import { randomUUID } from "node:crypto";
import nock from "nock";
import { beforeAll, expect, it, vi } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { createConfigs } from "../../src/db/configs.ts";
import { getInstallationId } from "../../src/db/installations.ts";
import { createLocks } from "../../src/db/locks.ts";
import { createTransactions } from "../../src/db/transactions.ts";
import { env, saleorApiUrl, useWebhookServer } from "./webhookServer.ts";

const { table, webhook } = useWebhookServer();
const installationId = getInstallationId(saleorApiUrl);
const configs = createConfigs(table);
const transactions = createTransactions(table);
const accountId = "test-account";
const configId = "payments";
const testKey = "pk" + "_test_requested_fixture";
const saleor = new URL(saleorApiUrl);
const api = "https://api.monei.com";

beforeAll(async () => {
  const { encrypt } = createSecrets(env);
  const credentials = { test: { accountId, key: await encrypt(testKey) } };
  await configs.create(installationId, configId, {
    name: "Test payments",
    mode: "test",
    credentials,
    methods: ["card"],
    orderIdPrefix: "",
  });
  await configs.create(installationId, "switched", {
    name: "Live payments",
    mode: "live",
    credentials: {
      ...credentials,
      live: { accountId: "live-account", key: await encrypt("mk" + "_live_requested_fixture") },
    },
    methods: ["card"],
    orderIdPrefix: "",
  });
});

async function attempt(options: { config?: string; account?: string; amount?: number } = {}) {
  const id = Buffer.from(`TransactionItem:${randomUUID()}`).toString("base64");
  const paymentId = randomUUID();
  const path = `/v1/payments/${paymentId}`;
  const createdAmount = options.amount ?? 3600;
  const idempotencyKey = randomUUID();
  const config = options.config ?? configId;
  await transactions.createIntent(installationId, id, {
    configId: config,
    orderId: "test-order",
    mode: "test",
    accountId: options.account ?? accountId,
    actionType: "AUTHORIZATION",
    amount: createdAmount,
  });
  await transactions.bindPayment(installationId, {
    saleorTransactionId: id,
    moneiPaymentId: paymentId,
    configId: config,
  });

  const monei = () => nock(api, { reqheaders: { authorization: testKey } });
  function payment(status: string, fields: object = {}) {
    return { id: paymentId, currency: "EUR", status, amount: createdAmount, ...fields };
  }
  function fetched(status: string, fields?: object) {
    return monei().get(path).reply(200, payment(status, fields));
  }
  async function send(
    event: "charge" | "cancelation" | "refund",
    amount: number,
    refundedAmount = 0,
    key: string = idempotencyKey,
  ) {
    return webhook(`transaction-${event}-requested`, {
      action: { amount, currency: "EUR" },
      transaction: { id, refundedAmount: { amount: refundedAmount } },
      idempotencyKey: key,
    });
  }
  function reportRelease(amount: number) {
    return nock(saleor.origin, { reqheaders: { authorization: "Bearer test-installation" } }).post(
      saleor.pathname,
      (body) =>
        body.query.includes("transactionEventReport") &&
        JSON.stringify(body.variables) ===
          JSON.stringify({
            id,
            type: "CANCEL_SUCCESS",
            pspReference: `${paymentId}-c`,
            amount,
          }),
    );
  }
  function readSaleorTransaction() {
    return nock(saleor.origin, { reqheaders: { authorization: "Bearer test-installation" } }).post(
      saleor.pathname,
      (body) => body.query.includes("query ReadTransactionCharge") && body.variables.id === id,
    );
  }
  function readSaleorRefundedAmount(amount: number) {
    return readSaleorTransaction().reply(200, {
      data: {
        transaction: { chargedAmount: { amount: createdAmount / 100 }, refundedAmount: { amount } },
      },
    });
  }
  return {
    paymentId, path, monei, payment, fetched, send, reportRelease,
    readSaleorTransaction, readSaleorRefundedAmount,
  };
}

async function result(response: Response, expected: object) {
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject(expected);
}

it("reports an already captured payment under its original PSP reference", async () => {
  const tx = await attempt();
  const read = tx.fetched("SUCCEEDED");
  await result(await tx.send("charge", 36), {
    result: "CHARGE_SUCCESS",
    pspReference: tx.paymentId,
    amount: 36,
  });
  expect(read.isDone()).toBe(true);
});

it("refuses to record a capture whose answer is still authorized", async () => {
  const tx = await attempt();
  tx.fetched("AUTHORIZED");
  const capture = tx
    .monei()
    .post(`${tx.path}/capture`, { amount: 3600 })
    .reply(200, tx.payment("AUTHORIZED", { statusMessage: "Capture was declined" }));
  await result(await tx.send("charge", 36), {
    result: "CHARGE_FAILURE",
    message: "Capture was declined",
  });
  expect(capture.isDone()).toBe(true);
});

it("returns the expired authorization reason without calling capture", async () => {
  const tx = await attempt();
  tx.fetched("EXPIRED", { statusMessage: "The authorization expired" });
  await result(await tx.send("charge", 36), {
    result: "CHARGE_FAILURE",
    message: "The authorization expired",
  });
});

it("reports the released balance before acknowledging a partial capture", async () => {
  const tx = await attempt();
  tx.fetched("AUTHORIZED");
  const capture = tx
    .monei()
    .post(`${tx.path}/capture`, { amount: 1000 })
    .reply(200, tx.payment("SUCCEEDED", { amount: 1000 }));
  const release = tx.reportRelease(26).reply(200, {
    data: { transactionEventReport: { alreadyProcessed: false, errors: [] } },
  });
  await result(await tx.send("charge", 10), {
    result: "CHARGE_SUCCESS",
    pspReference: tx.paymentId,
    amount: 10,
  });
  expect(capture.isDone()).toBe(true);
  expect(release.isDone()).toBe(true);
});

it("retries a failed authorization release report without capturing again", async () => {
  const tx = await attempt();
  tx.fetched("AUTHORIZED");
  tx.monei()
    .post(`${tx.path}/capture`, { amount: 1000 })
    .reply(200, tx.payment("SUCCEEDED", { amount: 1000 }));
  const lostAnswer = tx.reportRelease(26).replyWithError("Report response lost");
  expect((await tx.send("charge", 10)).status).toBe(503);
  expect(lostAnswer.isDone()).toBe(true);

  tx.fetched("SUCCEEDED", { amount: 1000 });
  const repeat = tx.reportRelease(26).reply(200, {
    data: { transactionEventReport: { alreadyProcessed: true, errors: [] } },
  });
  await result(await tx.send("charge", 10), {
    result: "CHARGE_SUCCESS",
    pspReference: tx.paymentId,
    amount: 10,
  });
  expect(repeat.isDone()).toBe(true);
});

it("passes MONEI's partial capture refusal to the merchant", async () => {
  const tx = await attempt();
  tx.fetched("AUTHORIZED");
  tx.monei().post(`${tx.path}/capture`, { amount: 1000 }).reply(400, {
    status: "ERROR",
    statusCode: 400,
    message: "Partial captures are not enabled in your account",
  });
  await result(await tx.send("charge", 10), {
    result: "CHARGE_FAILURE",
    message: "Partial captures are not enabled in your account",
  });
});

it("asks staff to try again when MONEI answers an in-flight capture with HTTP 400", async () => {
  const tx = await attempt();
  tx.fetched("AUTHORIZED").post(`${tx.path}/capture`, { amount: 3600 }).reply(400, {
    status: "ERROR",
    statusCode: 400,
    message: "Request is in progress, please try again later",
  });
  await result(await tx.send("charge", 36), {
    result: "CHARGE_FAILURE",
    message: "Try again in a moment.",
  });
});

it("recovers a captured payment even when a dashboard refund preceded the charge retry", async () => {
  const tx = await attempt();
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("charge", 36), {
    result: "CHARGE_SUCCESS",
    pspReference: tx.paymentId,
    amount: 36,
  });
});

it("cancels a pending payment and reports the requested amount of zero", async () => {
  const tx = await attempt();
  tx.fetched("PENDING");
  const cancel = tx.monei().post(`${tx.path}/cancel`).reply(200, tx.payment("CANCELED"));
  await result(await tx.send("cancelation", 0), {
    result: "CANCEL_SUCCESS",
    pspReference: tx.paymentId,
    amount: 0,
  });
  expect(cancel.isDone()).toBe(true);
});

it("refuses a partial cancellation before sending it to MONEI", async () => {
  const tx = await attempt();
  tx.fetched("AUTHORIZED");
  await result(await tx.send("cancelation", 18), {
    result: "CANCEL_FAILURE",
    message: "Partial cancellation is unavailable.",
  });
});

it("reports MONEI's cancellation refusal", async () => {
  const tx = await attempt();
  tx.fetched("AUTHORIZED");
  tx.monei().post(`${tx.path}/cancel`).reply(400, {
    status: "ERROR",
    statusCode: 400,
    message: "The payment cannot be canceled",
  });
  await result(await tx.send("cancelation", 36), {
    result: "CANCEL_FAILURE",
    message: "The payment cannot be canceled",
  });
});

it("acknowledges an already canceled payment without canceling it again", async () => {
  const tx = await attempt();
  const read = tx.fetched("CANCELED");
  await result(await tx.send("cancelation", 36), { result: "CANCEL_SUCCESS", amount: 36 });
  expect(read.isDone()).toBe(true);
});

it("refuses refunds beyond the remaining charge", async () => {
  const tx = await attempt();
  tx.readSaleorRefundedAmount(18);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("refund", 19, 18), {
    result: "REFUND_FAILURE",
    message: "Refund exceeds the remaining amount.",
  });
});

it("keeps the refund marker when a successful HTTP answer does not confirm the requested total", async () => {
  const tx = await attempt();
  tx.readSaleorRefundedAmount(18);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  const refund = tx
    .monei()
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));
  expect((await tx.send("refund", 18, 18)).status).toBe(503);
  expect(refund.isDone()).toBe(true);

  tx.readSaleorRefundedAmount(18);
  tx.fetched("REFUNDED", { refundedAmount: 3600 });
  await result(await tx.send("refund", 18, 18, "other-refund"), { result: "REFUND_FAILURE" });
  tx.readSaleorRefundedAmount(18);
  tx.fetched("REFUNDED", { refundedAmount: 3600 });
  await result(await tx.send("refund", 18, 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r3600`,
  });
});

it("clears the refund marker immediately after a clean MONEI refusal", async () => {
  const tx = await attempt();
  tx.readSaleorRefundedAmount(0);
  tx.fetched("SUCCEEDED").post(`${tx.path}/refund`, { amount: 1800 }).reply(400, {
    status: "ERROR",
    statusCode: 400,
    message: "The payment cannot be refunded",
  });
  await result(await tx.send("refund", 18), {
    result: "REFUND_FAILURE",
    message: "The payment cannot be refunded",
  });

  tx.readSaleorRefundedAmount(0);
  const retry = tx
    .fetched("SUCCEEDED")
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));
  await result(await tx.send("refund", 18, 0, "another-key"), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
  });
  expect(retry.isDone()).toBe(true);
});

it.each([
  { applied: true, name: "reconciles an applied refund after a MONEI timeout" },
  { applied: false, name: "sends the refund on retry when MONEI did not apply it" },
])("$name", async ({ applied }) => {
  const tx = await attempt();
  vi.useFakeTimers({ toFake: ["performance"] });
  tx.readSaleorRefundedAmount(0);
  tx.monei()
    .get(tx.path)
    .reply(200, () => {
      vi.advanceTimersByTime(12_000);
      return tx.payment("SUCCEEDED");
    });
  const timeout = tx
    .monei()
    .post(`${tx.path}/refund`, { amount: 1800 })
    .delay(4_000)
    .reply(200, tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));
  expect((await tx.send("refund", 18)).status).toBe(503);
  expect(timeout.isDone()).toBe(true);

  tx.readSaleorRefundedAmount(0);
  const retry = applied
    ? tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 })
    : tx
        .fetched("SUCCEEDED")
        .post(`${tx.path}/refund`, { amount: 1800 })
        .reply(200, tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));
  await result(await tx.send("refund", 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
    amount: 18,
  });
  expect(retry.isDone()).toBe(true);
});

it("blocks another refund key during the ten-minute unknown-outcome window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const tx = await attempt();
  tx.readSaleorRefundedAmount(0);
  tx.fetched("SUCCEEDED");
  tx.monei().post(`${tx.path}/refund`, { amount: 1800 }).reply(409, {
    status: "ERROR",
    statusCode: 409,
    message: "Request already in progress",
  });
  expect((await tx.send("refund", 18)).status).toBe(503);

  vi.advanceTimersByTime(10 * 60_000 - 1);
  tx.readSaleorRefundedAmount(0);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("refund", 18, 0, "another-key"), {
    result: "REFUND_FAILURE",
    message: "A previous refund is still being confirmed; try again in a few minutes.",
  });
  tx.readSaleorRefundedAmount(0);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("refund", 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
  });
});

it("keeps equal grants from claiming the same dashboard refund during the marker window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const tx = await attempt();
  tx.readSaleorRefundedAmount(0);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("refund", 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
    amount: 18,
  });

  vi.advanceTimersByTime(59_999);
  tx.readSaleorRefundedAmount(0);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("refund", 18, 0, "another-grant"), {
    result: "REFUND_FAILURE",
    message: "A previous refund is still being confirmed; try again in a few minutes.",
  });

  tx.readSaleorRefundedAmount(0);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("refund", 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
    amount: 18,
  });
});

it("tells staff the unrecorded amount when it differs from the requested refund", async () => {
  const tx = await attempt();
  tx.readSaleorRefundedAmount(0);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("refund", 10), {
    result: "REFUND_FAILURE",
    message: "MONEI shows 18.00 refunded that Saleor does not; refund exactly 18.00 to record it.",
  });
});

it("tells the original refund key how much Saleor missed after another refund", async () => {
  const tx = await attempt();
  tx.readSaleorRefundedAmount(0);
  tx.fetched("SUCCEEDED")
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));
  await result(await tx.send("refund", 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
  });

  tx.readSaleorRefundedAmount(0);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 2800 });
  await result(await tx.send("refund", 18), {
    result: "REFUND_FAILURE",
    message: "MONEI shows 28.00 refunded that Saleor does not; refund exactly 28.00 to record it.",
  });
});

it("reconciles an unrecorded 18.00 refund after the marker expires without refunding twice", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const tx = await attempt();
  tx.readSaleorRefundedAmount(0);
  tx.fetched("SUCCEEDED")
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));
  await result(await tx.send("refund", 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
  });

  vi.advanceTimersByTime(60_000);
  const saleorRead = tx.readSaleorRefundedAmount(0);
  const refund = tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 })
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("REFUNDED", { refundedAmount: 3600 }));
  await result(await tx.send("refund", 18, 0, "reconcile-missing-refund"), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
    amount: 18,
  });
  expect(saleorRead.isDone()).toBe(true);
  expect(refund.isDone()).toBe(false);
});

it("alerts support when Saleor shows more refunded than MONEI", async () => {
  const tx = await attempt();
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  tx.readSaleorRefundedAmount(10);
  tx.fetched("SUCCEEDED");
  await result(await tx.send("refund", 18, 10), {
    result: "REFUND_FAILURE",
    message: "Saleor shows more refunded than MONEI; contact support.",
  });
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"level":"critical"'));
});

it("retries a competing refund while the first MONEI refund is in flight", async () => {
  const tx = await attempt();
  const key = "another-key";
  tx.readSaleorRefundedAmount(0);
  tx.fetched("SUCCEEDED");
  const arrived = Promise.withResolvers<void>();
  const respond = Promise.withResolvers<object>();
  tx.monei()
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, async () => {
      arrived.resolve();
      return respond.promise;
    });
  const first = tx.send("refund", 18);
  await arrived.promise;
  try {
    expect((await tx.send("refund", 18, 0, key)).status).toBe(503);
  } finally {
    respond.resolve(tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));
  }
  await result(await first, { result: "REFUND_SUCCESS" });
});

it("refuses an equal grant until Saleor records the first refund, even inside the marker window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const tx = await attempt();
  tx.readSaleorRefundedAmount(0);
  tx.fetched("SUCCEEDED")
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));
  await result(await tx.send("refund", 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
  });

  vi.advanceTimersByTime(59_999);
  tx.readSaleorRefundedAmount(0);
  const refund = tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 })
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("REFUNDED", { refundedAmount: 3600 }));
  await result(await tx.send("refund", 18, 0, "second-grant"), {
    result: "REFUND_FAILURE",
    message: "A previous refund is still being confirmed; try again in a few minutes.",
  });
  expect(refund.isDone()).toBe(false);

  tx.readSaleorRefundedAmount(18);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("refund", 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
  });
  expect(refund.isDone()).toBe(false);

  tx.readSaleorRefundedAmount(18);
  tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 });
  await result(await tx.send("refund", 18, 0, "grant-after-recording"), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r3600`,
  });
  expect(refund.isDone()).toBe(true);
});

it("refunds an equal second grant delivered with a stale Saleor total after the marker expires", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const tx = await attempt();
  tx.readSaleorRefundedAmount(0);
  tx.fetched("SUCCEEDED")
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));
  await result(await tx.send("refund", 18), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r1800`,
  });

  vi.advanceTimersByTime(70_000);
  const saleorRead = tx.readSaleorRefundedAmount(18);
  const refund = tx.fetched("PARTIALLY_REFUNDED", { refundedAmount: 1800 })
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("REFUNDED", { refundedAmount: 3600 }));
  await result(await tx.send("refund", 18, 0, "second-grant"), {
    result: "REFUND_SUCCESS",
    pspReference: `${tx.paymentId}-r3600`,
    amount: 18,
  });
  expect(saleorRead.isDone()).toBe(true);
  expect(refund.isDone()).toBe(true);
});

it("answers 503 without calling MONEI to refund when the Saleor read fails", async () => {
  const tx = await attempt();
  const saleorRead = tx.readSaleorTransaction().reply(500);
  const refund = tx.fetched("SUCCEEDED")
    .post(`${tx.path}/refund`, { amount: 1800 })
    .reply(200, tx.payment("PARTIALLY_REFUNDED", { refundedAmount: 1800 }));

  expect((await tx.send("refund", 18)).status).toBe(503);
  expect(saleorRead.isDone()).toBe(true);
  expect(refund.isDone()).toBe(false);
});

it("asks staff to try again when another operation holds the charge lock", async () => {
  const tx = await attempt();
  const lease = await createLocks(table).take(tx.paymentId);
  expect(lease).toBeDefined();
  await result(await tx.send("charge", 36), {
    result: "CHARGE_FAILURE",
    message: "Try again in a moment.",
  });
  await lease?.release();
});

it("captures with the recorded test credentials after the config switches to live", async () => {
  const tx = await attempt({ config: "switched" });
  const capture = tx
    .fetched("AUTHORIZED")
    .post(`${tx.path}/capture`, { amount: 3600 })
    .reply(200, tx.payment("SUCCEEDED"));
  await result(await tx.send("charge", 36), { result: "CHARGE_SUCCESS" });
  expect(capture.isDone()).toBe(true);
});

it("alerts support and refuses payment actions after the recorded account changes", async () => {
  const tx = await attempt({ account: "original-account" });
  const logs = vi.spyOn(console, "error").mockImplementation(() => {});
  await result(await tx.send("refund", 18), {
    result: "REFUND_FAILURE",
    message: "Credentials for this payment are unavailable.",
  });
  expect(logs).toHaveBeenCalledWith(expect.stringContaining('"level":"critical"'));
});

it.each([
  { status: "AUTHORIZED", amount: 18, message: "The payment cannot be refunded." },
  { status: "SUCCEEDED", amount: 0, message: "The refund amount must be positive." },
])(
  "refuses a refund of $amount on a $status payment without a MONEI refund call",
  async ({ status, amount, message }) => {
    const tx = await attempt();
    tx.fetched(status);
    const refund = tx.monei().post(`${tx.path}/refund`).reply(500);
    await result(await tx.send("refund", amount), { result: "REFUND_FAILURE", message });
    expect(refund.isDone()).toBe(false);
  },
);

it("refuses to capture above the authorized amount before calling MONEI", async () => {
  const tx = await attempt();
  tx.fetched("AUTHORIZED");
  const capture = tx.monei().post(`${tx.path}/capture`).reply(500);
  await result(await tx.send("charge", 37), {
    result: "CHARGE_FAILURE",
    message: "Charge exceeds the authorized amount.",
  });
  expect(capture.isDone()).toBe(false);
});
