import type {
  ConfirmPaymentParams,
  PaymentResult as MoneiPaymentResult,
  SubmitResult,
} from "@monei-js/components";
import type { PaymentMethod } from "./graphql.ts";
import type { PaymentResult } from "./hosted.ts";

export type OnsitePaymentMethod = Exclude<PaymentMethod, "mbway" | "multibanco">;

export type MountOnsiteOptions = {
  method: OnsitePaymentMethod;
  language?: string;
};

function followChallenge(result: MoneiPaymentResult) {
  const action = result.nextAction;
  if (action?.type === "CHALLENGE" && action.redirectUrl?.includes("/confirm?paymentToken")) {
    globalThis.location.assign(action.redirectUrl);
  }
}

/** Complete any challenge after starting with a saved card, then read the result with finish. */
export async function confirmStoredCard({ paymentId, result }: PaymentResult): Promise<void> {
  if (!paymentId || !result.endsWith("_ACTION_REQUIRED")) return;
  try {
    const { confirmPayment } = await import("@monei-js/components");
    followChallenge(await confirmPayment({ paymentId }));
  } catch {
    // Let Saleor read the outcome when confirmation is interrupted.
  }
}

/** Mount a payment for one attempt, then let the caller read its status with finish. */
export async function mountOnsite(
  { paymentId }: PaymentResult,
  element: HTMLElement,
  { method, language }: MountOnsiteOptions,
): Promise<void> {
  if (!paymentId) throw new Error("This payment has no MONEI payment ID.");

  let form: HTMLFormElement | undefined;
  let component: { destroy(): Promise<void> } | undefined;
  try {
    const { Bizum, CardInput, PayPal, PaymentRequest, confirmPayment } =
      await import("@monei-js/components");
    const props = { paymentId, language };

    await new Promise<void>((done) => {
      let hasSubmitted = false;
      const onError = () => {
        // PayPal can report a payer-details error immediately before submitting its token.
        queueMicrotask(() => {
          if (hasSubmitted) return;
          hasSubmitted = true;
          done();
        });
      };
      const submit = async (
        tokenize: () => SubmitResult | Promise<SubmitResult>,
        paymentMethod?: ConfirmPaymentParams["paymentMethod"],
      ) => {
        if (hasSubmitted) return;
        hasSubmitted = true;
        try {
          const { token } = await tokenize();
          if (!token) return;
          followChallenge(
            await confirmPayment({
              ...props,
              paymentToken: token,
              ...(paymentMethod && { paymentMethod }),
            }),
          );
        } catch {
          // Saleor checks MONEI for the outcome even if confirmation throws.
        } finally {
          done();
        }
      };

      if (method === "card") {
        const card = new CardInput({ ...props, onError });
        component = card;
        const doc = element.ownerDocument;
        form = doc.createElement("form");
        const fields = doc.createElement("div");
        const label = doc.createElement("label");
        label.textContent = "Name on Card";
        const name = doc.createElement("input");
        name.autocomplete = "cc-name";
        name.required = true;
        label.append(name);
        const button = doc.createElement("button");
        button.textContent = "Pay";
        button.disabled = true;
        form.append(fields, label, button);
        element.append(form);

        form.onsubmit = (event) => {
          event.preventDefault();
          button.disabled = true;
          const cardholderName = name.value.trim();
          void submit(() => card.submit?.({ cardholderName }) ?? {}, {
            card: { cardholderName },
          });
        };
        void card.render(fields).then(() => {
          if (!hasSubmitted) button.disabled = false;
        }, onError);
        return;
      }

      const Widget = {
        bizum: Bizum,
        paypal: PayPal,
        applePay: PaymentRequest,
        googlePay: PaymentRequest,
      }[method];
      const widget = new Widget({
        ...props,
        onSubmit: (data) => void submit(() => data),
        onError,
        onLoad: (isSupported) => {
          if (!isSupported) onError();
        },
      });
      component = widget;
      void widget.render(element).catch(onError);
    });
  } catch {
    // Let the caller read the transaction if the SDK could not mount.
  } finally {
    form?.remove();
    void component?.destroy().catch(() => {});
  }
}
