import { expect, it, vi } from "vitest";
import { transactionData } from "../../../service/src/payments/createRequest.ts";
import { finish, startPayment, type GraphqlClient } from "../src/index.ts";

const transactionId = "saleor-transaction";
const started = { type: "CHARGE_ACTION_REQUIRED", message: null };
const redirected = {
  paymentId: "monei-payment",
  redirectUrl: "https://pay.example.test/checkout",
};

function response(type: string, data: object | null) {
  return {
    transaction: { id: transactionId },
    transactionEvent: { ...started, type },
    data,
    errors: [],
  };
}

it("sends only storefront data that the service's strict schema accepts", async () => {
  const request = vi.fn().mockResolvedValue({
    transactionInitialize: response("CHARGE_ACTION_REQUIRED", redirected),
  });
  await startPayment(request as GraphqlClient, {
    checkoutId: "checkout",
    method: "card",
    flow: "hosted",
    returnUrl: "https://shop.example.test/return",
  });
  const [, { gateway }] = request.mock.calls[0];
  expect(transactionData.parse(gateway.data)).toEqual({
    method: "card",
    flow: "hosted",
    returnUrl: "https://shop.example.test/return",
  });
});

it.each([
  { result: "CHARGE_SUCCESS", data: null, description: "returns a later success" },
  {
    result: "CHARGE_ACTION_REQUIRED",
    data: redirected,
    description: "returns a redirect when the payment is bound",
  },
])("finish polls a pending payment and $description", async ({ result, data }) => {
  vi.useFakeTimers();
  try {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        transactionProcess: response("CHARGE_ACTION_REQUIRED", { pending: true }),
      })
      .mockResolvedValueOnce({ transactionProcess: response(result, data) });
    const finishing = finish(request as GraphqlClient, transactionId);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await finishing).toEqual({ transactionId, result, ...data });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenLastCalledWith(expect.stringContaining("transactionProcess"), {
      id: transactionId,
    });
  } finally {
    vi.useRealTimers();
  }
});

it("returns the pending result after two minutes", async () => {
  vi.useFakeTimers();
  try {
    const result = "CHARGE_ACTION_REQUIRED";
    const data = { pending: true };
    const request = vi.fn().mockResolvedValue({ transactionProcess: response(result, data) });
    const settled = vi.fn();
    const finishing = finish(request as GraphqlClient, transactionId).finally(settled);
    const outcome = expect(finishing).resolves.toEqual({ transactionId, result, ...data });
    await vi.advanceTimersByTimeAsync(119_999);
    expect(settled).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledTimes(1);
    await outcome;
  } finally {
    vi.useRealTimers();
  }
});
