import nock from "nock";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Deadline } from "../../src/deadline.ts";
import { createMoneiClients } from "../../src/monei/client.ts";

const api = "https://api.monei.com";
const allowedMethods = "/v1/allowed-payment-methods";

beforeEach(() => nock.disableNetConnect());
afterEach(() => {
  nock.cleanAll();
  nock.enableNetConnect();
});

it("uses the right tenant's key for calls interleaved A, B, A", async () => {
  const keyA = "pk" + "_test_tenant_a_fixture";
  const keyB = "pk" + "_test_tenant_b_fixture";
  const forKey = createMoneiClients({ version: "3.23.50" });
  const clientA = forKey(keyA);
  const clientB = forKey(keyB);
  const seen: string[] = [];

  const mock = nock(api, {
    reqheaders: { "user-agent": `MONEI/Saleor/1.0.0 (Saleor v3.23.50; Node ${process.version})` },
  })
    .get(allowedMethods)
    .times(3)
    .reply(200, (request: Request) => {
      seen.push(request.headers.get("authorization") ?? "");
      return { paymentMethods: ["card"] };
    });

  await clientA.paymentMethods.getAllowed();
  await clientB.paymentMethods.getAllowed();
  await forKey(keyA).paymentMethods.getAllowed();

  expect(seen).toEqual([keyA, keyB, keyA]);
  expect(mock.isDone()).toBe(true);
});

it("aborts the second HTTP call when the first used most of the webhook budget", async () => {
  const body = { paymentMethods: ["card"] };
  const mock = nock(api)
    .get(allowedMethods)
    .delay(1500)
    .reply(200, body)
    .get(allowedMethods)
    .delay(1000)
    .reply(200, body);
  const forKey = createMoneiClients({}, new Deadline(3_000));
  const monei = forKey("pk" + "_test_deadline_fixture");

  await expect(monei.paymentMethods.getAllowed()).resolves.toEqual(body);
  await expect(monei.paymentMethods.getAllowed()).rejects.toMatchObject({ code: "ERR_CANCELED" });
  expect(mock.isDone()).toBe(true);
});
