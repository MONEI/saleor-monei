import nock from "nock";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { createSaleorClient } from "../../src/saleor/client.ts";
import { reportTransactionEvent } from "../../src/saleor/report.ts";

const saleor = createSaleorClient({ STAGE: "production", ALLOW_HTTP: false });

const origin = "https://saleor.example.test";
const auth = { saleorApiUrl: `${origin}/graphql/`, token: "saleor-installation-fixture" };
const event = {
  id: "transaction-1",
  type: "CHARGE_SUCCESS",
  pspReference: "payment-1",
  amount: 19.99,
} as const;
beforeEach(() => nock.disableNetConnect());

afterEach(() => {
  nock.cleanAll();
  nock.enableNetConnect();
});

function reportRequest(matchesBody: (body: { query: string; variables: unknown }) => boolean = () => true) {
  return nock(origin, { reqheaders: { authorization: "Bearer saleor-installation-fixture" } })
    .post("/graphql/", matchesBody);
}

it("finishes an already processed report and lets Saleor assign the event time", async () => {
  const request = reportRequest((body) => {
    expect(body.query).not.toMatch(/\btime\b/);
    expect(body.variables).toEqual({
      id: "transaction-1",
      type: "CHARGE_SUCCESS",
      pspReference: "payment-1",
      amount: 19.99,
    });
    return true;
  }).reply(200, { data: { transactionEventReport: { alreadyProcessed: true, errors: [] } } });

  const delayedEvent = { ...event, time: "2026-11-30T00:00:00Z" };
  await expect(reportTransactionEvent(saleor, auth, delayedEvent, new Deadline())).resolves.toBe("done");
  expect(request.isDone()).toBe(true);
});

it("returns gone when Saleor has deleted the transaction so the callback can stop retrying", async () => {
  reportRequest().reply(200, {
    data: { transactionEventReport: { alreadyProcessed: null, errors: [{ code: "NOT_FOUND" }] } },
  });
  await expect(reportTransactionEvent(saleor, auth, event, new Deadline())).resolves.toBe("gone");
});

it("throws when Saleor refuses a paid event with INCORRECT_DETAILS in an HTTP 200", async () => {
  reportRequest().reply(200, {
    data: { transactionEventReport: { errors: [{ code: "INCORRECT_DETAILS" }] } },
  });
  await expect(reportTransactionEvent(saleor, auth, event, new Deadline())).rejects.toThrow(
    "Saleor refused to report the transaction event",
  );
});

it("keeps a top-level GraphQL failure retryable instead of treating it as a missing transaction", async () => {
  reportRequest().reply(200, {
    data: { transactionEventReport: null },
    errors: [{ message: "Permission denied" }],
  });
  await expect(reportTransactionEvent(saleor, auth, event, new Deadline())).rejects.toThrow(
    "Invalid Saleor transaction event response",
  );
});
