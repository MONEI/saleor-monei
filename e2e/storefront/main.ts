import {
  confirmStoredCard,
  deleteStoredCard,
  finish,
  getMethods,
  mountOnsite,
  payHosted,
  startPayment,
  type GraphqlClient,
  type OnsitePaymentMethod,
  type PaymentMethod,
  type PaymentResult,
} from "@monei-js/saleor";

const app = document.querySelector<HTMLElement>("main")!;
const status = document.querySelector<HTMLElement>("#status")!;
const params = new URLSearchParams(location.search);
const address = {
  firstName: "Test",
  lastName: "Buyer",
  streetAddress1: "Calle Mayor 1",
  city: "Madrid",
  countryArea: "Madrid",
  postalCode: "28013",
  country: "ES",
};
const labels: Record<PaymentMethod, string> = {
  card: "Card",
  bizum: "Bizum",
  paypal: "PayPal",
  applePay: "Apple Pay",
  googlePay: "Google Pay",
  mbway: "MB WAY",
  multibanco: "Multibanco",
};

const graphql: GraphqlClient = async <Data>(query: string, variables: Record<string, unknown>) => {
  const token = sessionStorage.getItem("saleorBuyer");
  const response = await fetch("/graphql/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ query, variables }),
  });
  const result = (await response.json()) as {
    data?: Data;
    errors?: { message: string }[];
  };
  if (!response.ok || result.errors?.length || !result.data) {
    throw new Error(result.errors?.[0]?.message ?? "Could not reach Saleor.");
  }
  return result.data;
};

type MutationErrors = { errors: { code: string; message: string }[] };
const channel = params.get("channel") ?? "eur-charge";

function check(result: MutationErrors) {
  if (result.errors.length) throw new Error(result.errors[0].message || result.errors[0].code);
}

function showError(error: unknown) {
  status.textContent =
    error instanceof Error ? error.message : "The request could not be completed.";
}

function button(label: string, action: () => Promise<void>) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.onclick = async () => {
    const buttons = [...app.querySelectorAll("button")];
    buttons.forEach((button) => {
      button.disabled = true;
    });
    try {
      await action();
    } catch (error) {
      showError(error);
    } finally {
      buttons.forEach((button) => {
        button.disabled = false;
      });
    }
  };
  app.append(element);
}

function heading(label: string) {
  const element = document.createElement("h2");
  element.textContent = label;
  app.append(element);
}

async function createCheckout(variantId: string) {
  const { checkoutCreate } = await graphql<{
    checkoutCreate: MutationErrors & {
      checkout: { id: string; delivery: { id: string }[] } | null;
    };
  }>(
    `
      mutation CreateCheckout($input: CheckoutCreateInput!) {
        checkoutCreate(input: $input) {
          checkout {
            id
            delivery: availableShippingMethods {
              id
            }
          }
          errors {
            code
            message
          }
        }
      }
    `,
    {
      input: {
        channel,
        lines: [{ variantId, quantity: Number(params.get("quantity") ?? "1") }],
        ...(sessionStorage.getItem("saleorBuyer") ? {} : { email: "buyer@example.test" }),
        billingAddress: address,
        shippingAddress: address,
      },
    },
  );
  check(checkoutCreate);
  const checkout = checkoutCreate.checkout;
  if (!checkout?.delivery[0]) throw new Error("Saleor did not offer a delivery method.");

  const { checkoutDeliveryMethodUpdate } = await graphql<{
    checkoutDeliveryMethodUpdate: MutationErrors;
  }>(
    `
      mutation SelectDelivery($id: ID!, $delivery: ID!) {
        checkoutDeliveryMethodUpdate(id: $id, deliveryMethodId: $delivery) {
          errors {
            code
            message
          }
        }
      }
    `,
    { id: checkout.id, delivery: checkout.delivery[0].id },
  );
  check(checkoutDeliveryMethodUpdate);
  return checkout.id;
}

function checkoutUrl(id: string) {
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set("checkout", id);
  if (channel !== "eur-charge") url.searchParams.set("channel", channel);
  return url;
}

const transactionKey = (id: string) => `transaction:${id}`;

async function showPaymentMethods(id: string) {
  app.replaceChildren();
  heading("Checkout");
  const { methods, storedPaymentMethods } = await getMethods(graphql, id);
  if (!methods.length) status.textContent = "No MONEI payment methods are available.";
  if (methods.includes("card") && sessionStorage.getItem("saleorBuyer")) {
    button("Save card and pay", () => payOnsite(id, "card", { saveCard: true }));
    for (const card of storedPaymentMethods) {
      button(`Pay with ${card.name}`, () =>
        payOnsite(id, "card", { storedPaymentMethodId: card.paymentMethodId }),
      );
      button(`Delete ${card.name}`, async () => {
        await deleteStoredCard(graphql, channel, card.id);
        status.textContent = "Saved card deleted";
        await showPaymentMethods(id);
      });
    }
  }
  for (const method of methods) {
    button(`Pay with ${labels[method]}`, async () => {
      status.textContent = "Starting payment…";
      const result = await startPayment(graphql, {
        checkoutId: id,
        method,
        flow: "hosted",
        returnUrl: checkoutUrl(id).href,
      });
      if (result.redirectUrl) {
        sessionStorage.setItem(transactionKey(id), result.transactionId);
        payHosted(result);
      } else {
        await showResult(id, result);
      }
    });
    if (method !== "mbway" && method !== "multibanco") {
      button(`Onsite ${labels[method]}`, () => payOnsite(id, method));
    }
  }
}

async function payOnsite(
  id: string,
  method: OnsitePaymentMethod,
  options?: { saveCard?: boolean; storedPaymentMethodId?: string },
) {
  status.textContent = "Starting payment…";
  const returnUrl = checkoutUrl(id);
  returnUrl.searchParams.set("flow", "onsite");
  const start = await startPayment(graphql, {
    checkoutId: id,
    method,
    flow: "onsite",
    returnUrl: returnUrl.href,
    ...options,
  });
  if (!start.paymentId) return showResult(id, start, "onsite");

  sessionStorage.setItem(transactionKey(id), start.transactionId);
  history.replaceState(null, "", returnUrl);
  app.replaceChildren();
  heading(`Onsite ${labels[method]}`);
  const widget = document.createElement("div");
  app.append(widget);
  status.textContent = "Complete your payment below.";
  if (options?.storedPaymentMethodId) await confirmStoredCard(start);
  else await mountOnsite(start, widget, { method, language: "en" });
  status.textContent = "Checking payment…";
  await showResult(id, await finish(graphql, start.transactionId), "onsite");
}

async function completeCheckout(id: string) {
  const { checkoutComplete } = await graphql<{
    checkoutComplete: MutationErrors & { order: { id: string; number: string } | null };
  }>(
    `
      mutation CompleteCheckout($id: ID!) {
        checkoutComplete(id: $id) {
          order {
            id
            number
          }
          errors {
            code
            message
          }
        }
      }
    `,
    { id },
  );
  check(checkoutComplete);
  if (!checkoutComplete.order) throw new Error("Saleor did not return an order.");
  app.replaceChildren();
  heading("Order placed");
  status.textContent = `Order ${checkoutComplete.order.number}`;
}

async function showResult(id: string, result: PaymentResult, flow: "hosted" | "onsite" = "hosted") {
  status.textContent = result.result;
  if (result.result === "CHARGE_SUCCESS" || result.result === "AUTHORIZATION_SUCCESS") {
    app.replaceChildren();
    heading("Payment received");
    const { checkout } = await graphql<{ checkout: { chargeStatus: string } | null }>(
      `
        query CheckoutStatus($id: ID!) {
          checkout(id: $id) {
            chargeStatus
          }
        }
      `,
      { id },
    );
    if (checkout) {
      const charge = document.createElement("p");
      charge.textContent = `Charge status: ${checkout.chargeStatus}`;
      app.append(charge);
    }
    button("Complete checkout", () => completeCheckout(id));
    return;
  }

  await showPaymentMethods(id);
  if (flow === "hosted" && result.redirectUrl) {
    button("Resume payment", async () => {
      payHosted(result);
    });
  }
}

async function render() {
  const id = params.get("checkout");
  if (id) {
    const transactionId = sessionStorage.getItem(transactionKey(id));
    if (!transactionId) return showPaymentMethods(id);
    status.textContent = "Checking payment…";
    const flow = params.get("flow") === "onsite" ? "onsite" : "hosted";
    return showResult(id, await finish(graphql, transactionId), flow);
  }

  const variant = params.get("variant");
  if (!variant) {
    status.textContent = "Choose a product to start checkout.";
    return;
  }
  heading("Cart");
  button("Continue to checkout", async () => {
    const checkoutId = await createCheckout(variant);
    history.replaceState(null, "", checkoutUrl(checkoutId));
    await showPaymentMethods(checkoutId);
  });
}

void render().catch(showError);
