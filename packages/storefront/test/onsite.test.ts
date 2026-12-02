import type { BizumProps } from "@monei-js/components";
import { afterEach, expect, it, vi } from "vitest";
import { confirmStoredCard, mountOnsite } from "../src/index.ts";

const start = {
  transactionId: "saleor-transaction",
  result: "CHARGE_ACTION_REQUIRED",
  paymentId: "monei-payment",
};
const confirmPayment = vi.fn();
const render = vi.fn().mockResolvedValue(undefined);
let onSubmit: BizumProps["onSubmit"];

vi.mock("@monei-js/components", () => ({
  Bizum: class {
    constructor(props: BizumProps) {
      onSubmit = props.onSubmit;
    }

    render = render;
    destroy = vi.fn().mockResolvedValue(undefined);
  },
  CardInput: vi.fn(),
  PayPal: vi.fn(),
  PaymentRequest: vi.fn(),
  confirmPayment,
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("lets the buyer check Saleor after closing 3DS", async () => {
  confirmPayment.mockRejectedValueOnce({ statusCode: 499 });
  const mounted = mountOnsite(start, {} as HTMLElement, { method: "bizum" });
  await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
  onSubmit({ token: "test-payment-token" });
  await expect(mounted).resolves.toBeUndefined();
});

it("opens the challenge when confirmation returns its URL early", async () => {
  const redirectUrl = "https://pay.example.test/confirm?paymentToken=challenge";
  confirmPayment.mockResolvedValueOnce({ nextAction: { type: "CHALLENGE", redirectUrl } });
  const assign = vi.fn();
  vi.stubGlobal("location", { assign });

  const mounted = mountOnsite(start, {} as HTMLElement, { method: "bizum" });
  await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
  onSubmit({ token: "test-payment-token" });
  await mounted;

  expect(assign).toHaveBeenCalledExactlyOnceWith(redirectUrl);
});

it("confirms a saved-card challenge with the payment ID alone", async () => {
  confirmPayment.mockResolvedValueOnce({});

  await confirmStoredCard(start);

  expect(confirmPayment).toHaveBeenCalledExactlyOnceWith({ paymentId: "monei-payment" });
});
