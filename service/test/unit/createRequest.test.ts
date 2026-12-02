import { expect, it } from "vitest";
import {
  allowsCurrency,
  createRequest,
  type InitializePayload,
} from "../../src/payments/createRequest.ts";

const env = { PUBLIC_BASE_URL: "https://app.example.test/prefix", ALLOW_HTTP: false };
const payment = {
  installationId: "test-installation",
  configId: "test-config",
  prefix: "",
};
const payload: InitializePayload = {
  action: { actionType: "AUTHORIZATION", amount: 18, currency: "EUR" },
  transaction: {
    id: "VHJhbnNhY3Rpb25JdGVtOjBiZjA0ZDgzLWRhNGUtNGIyYi1iNWE2LWE4MTEzZjcyMTYxMQ==",
    chargedAmount: { amount: 0 },
  },
  sourceObject: {
    __typename: "Checkout",
    id: "Q2hlY2tvdXQ6MGJmMDRkODMtZGE0ZS00YjJiLWI1YTYtYTgxMTNmNzIxNjEx",
    channel: { id: "channel-eur", slug: "eur-authorize" },
  },
  data: {},
};
const hosted = { flow: "hosted", returnUrl: "https://shop.example.test/return" } as const;

it("preserves the Saleor authorization action for card", () => {
  const request = createRequest(env, payload, { ...hosted, method: "card" }, payment);
  expect(request.transactionType).toBe("AUTH");
  expect(request.callbackUrl).toBe(
    "https://app.example.test/prefix/api/callbacks/monei/test-installation/test-config",
  );
});

it("charges Bizum even in an authorization channel", () => {
  expect(createRequest(env, payload, { ...hosted, method: "bizum" }, payment).transactionType).toBe(
    "SALE",
  );
});

it("passes both MONEI wallet identifiers for Apple Pay", () => {
  expect(
    createRequest(env, payload, { ...hosted, method: "applePay" }, payment).allowedPaymentMethods,
  ).toEqual(["applePay", "googlePay"]);
});

it.each([
  ["mbway", ["mbway"]],
  ["multibanco", ["multibanco"]],
] as const)(
  "passes the MONEI identifier for hosted %s and offers it only in EUR",
  (method, expected) => {
    const request = createRequest(env, payload, { ...hosted, method }, payment);
    expect(request.allowedPaymentMethods).toEqual(expected);
    expect(allowsCurrency(method, "EUR")).toBe(true);
    expect(allowsCurrency(method, "USD")).toBe(false);
  },
);

it("refuses onsite MB WAY because MONEI requires a hosted flow", () => {
  expect(() =>
    createRequest(env, payload, { ...hosted, flow: "onsite", method: "mbway" }, payment),
  ).toThrow("requires hosted");
});

it.each([
  ["javascript:alert(1)", true],
  ["http://shop.test", false],
] as const)("refuses an unsafe return URL %s", (returnUrl, ALLOW_HTTP) => {
  expect(() =>
    createRequest(
      { ...env, ALLOW_HTTP },
      payload,
      { ...hosted, method: "card", returnUrl },
      payment,
    ),
  ).toThrow("absolute HTTPS");
});
