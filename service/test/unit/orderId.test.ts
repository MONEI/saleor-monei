import { expect, it } from "vitest";
import { createOrderId } from "../../src/orderId.ts";

const checkoutId = "Q2hlY2tvdXQ6MWJiMDE1NzUtOWVjNS00Y2NlLThkMDgtNzlmYjk3N2RmYjRk";
const orderId = "T3JkZXI6M2U0N2JmZGYtMWUzNy00ZjllLWE2N2YtYTMzNDE0MDM2OTIz";
const transactionId = "VHJhbnNhY3Rpb25JdGVtOjJmYmZlMGRiLTAxZGYtNDk0ZS05NzgxLTc1YmM1ZmRlNDIxNg==";
const cardPayment = { method: "card", sourceId: checkoutId, transactionId, prefix: "s2-" } as const;

it("uses the checkout UUID for card payments so the MONEI ID fits in 40 characters", () => {
  expect(createOrderId(cardPayment)).toBe("s2-1bb015759ec54cce8d0879fb977dfb4d");
});

it("decodes a Saleor order ID when the source has already become an order", () => {
  expect(createOrderId({ ...cardPayment, sourceId: orderId })).toBe(
    "s2-3e47bfdf1e374f9ea67fa33414036923",
  );
});

it("uses a fresh transaction UUID for processor-at-once Multibanco attempts", () => {
  expect(createOrderId({ ...cardPayment, method: "multibanco" })).toBe(
    "s2-2fbfe0db01df494e978175bc5fde4216",
  );
});

it("refuses a nine-character prefix that would exceed the MONEI limit", () => {
  expect(() => createOrderId({ ...cardPayment, prefix: "123456789" })).toThrow();
});
