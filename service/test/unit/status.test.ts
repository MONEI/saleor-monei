import type { PaymentStatus } from "@monei-js/node-sdk";
import { expect, it } from "vitest";
import { mapPaymentStatus } from "../../src/status.ts";

const payment = {
  id: "payment-1",
  amount: 1999,
  currency: "EUR",
  refundedAmount: 500,
  statusMessage: "Payment refused by issuer",
  nextAction: { redirectUrl: "https://pay.example.test/payment-1" },
};
const session = { context: "session", actionType: "CHARGE", hasCharge: false } as const;
const callback = { ...session, context: "callback" } as const;
const event = { pspReference: "payment-1", amount: 19.99 };

it("reports a succeeded payment as a refundable charge of 19.99 EUR for 1999 cents", () => {
  expect(mapPaymentStatus({ ...payment, status: "SUCCEEDED" }, session)).toEqual({
    ...event,
    result: "CHARGE_SUCCESS",
    availableActions: ["REFUND"],
  });
});

it("reports an authorization with Saleor's event name and allows capture and cancellation", () => {
  expect(mapPaymentStatus({ ...payment, status: "AUTHORIZED" }, session)).toEqual({
    ...event,
    result: "AUTHORIZATION_SUCCESS",
    availableActions: ["CHARGE", "CANCEL"],
  });
});

it("reports an authorization refusal as an authorization failure with the issuer's message", () => {
  expect(
    mapPaymentStatus({ ...payment, status: "FAILED" }, { ...session, actionType: "AUTHORIZATION" }),
  ).toEqual({
    ...event,
    result: "AUTHORIZATION_FAILURE",
    message: "Payment refused by issuer",
  });
});

it.each([
  { status: "CANCELED", message: "The buyer canceled the payment" },
  { status: "EXPIRED", message: "The payment expired" },
] satisfies { status: PaymentStatus; message: string }[])(
  "reports a $status charge session as a charge failure Saleor can accept",
  ({ status, message }) => {
    expect(mapPaymentStatus({ ...payment, status, statusMessage: message }, session)).toEqual({
      ...event,
      result: "CHARGE_FAILURE",
      message,
    });
  },
);

it("keeps a fully refunded payment from marking a checkout paid before Saleor has a charge", () => {
  expect(mapPaymentStatus({ ...payment, status: "REFUNDED" }, callback)).toEqual({
    ...event,
    result: "CHARGE_FAILURE",
    message: "The payment was refunded",
  });
});

it("does not report a second event for a refunded payment Saleor has already charged", () => {
  expect(
    mapPaymentStatus({ ...payment, status: "REFUNDED" }, { ...callback, hasCharge: true }),
  ).toBeUndefined();
});

it("keeps an existing session charge successful after a full refund without offering another refund", () => {
  expect(
    mapPaymentStatus({ ...payment, status: "REFUNDED" }, { ...session, hasCharge: true }),
  ).toEqual({
    ...event,
    result: "CHARGE_SUCCESS",
    availableActions: [],
  });
});

it("uses the gross charge when a partial refund occurs before the charge is recorded", () => {
  expect(mapPaymentStatus({ ...payment, status: "PARTIALLY_REFUNDED" }, session)).toEqual({
    ...event,
    result: "CHARGE_SUCCESS",
    availableActions: ["REFUND"],
  });
});

it("leaves existing partial-refund reconciliation alone when a success callback is redelivered", () => {
  expect(
    mapPaymentStatus(
      { ...payment, status: "PARTIALLY_REFUNDED" },
      { ...callback, hasCharge: true },
    ),
  ).toBeUndefined();
});

it("gives the buyer the redirect URL needed to continue a pending charge session", () => {
  expect(mapPaymentStatus({ ...payment, status: "PENDING" }, session)).toEqual({
    ...event,
    result: "CHARGE_ACTION_REQUIRED",
    data: { paymentId: "payment-1", redirectUrl: "https://pay.example.test/payment-1" },
  });
});

it("keeps a payment pending with the processor actionable in the session", () => {
  expect(
    mapPaymentStatus(
      { ...payment, status: "PENDING_PROCESSING" },
      { ...session, actionType: "AUTHORIZATION" },
    ),
  ).toEqual({
    ...event,
    result: "AUTHORIZATION_ACTION_REQUIRED",
    data: { paymentId: "payment-1", redirectUrl: "https://pay.example.test/payment-1" },
  });
});

it("does not create an action-required event from a pending callback", () => {
  expect(mapPaymentStatus({ ...payment, status: "PENDING" }, callback)).toBeUndefined();
});

it("does not report an account payout as a checkout charge", () => {
  expect(mapPaymentStatus({ ...payment, status: "PAID_OUT" }, callback)).toBeUndefined();
});
