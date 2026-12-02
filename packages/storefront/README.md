# MONEI for Saleor storefronts

Use `@monei-js/saleor` to take MONEI payments in a Saleor storefront. Install it with `@monei-js/components` version 2.

```sh
npm install @monei-js/saleor @monei-js/components@^2
```

Pass a `GraphqlClient` to the functions that call Saleor. The client takes a query and variables. It returns the GraphQL response's `data` object. Make the client throw on HTTP or GraphQL errors. Use the buyer's Saleor access token when the buyer signs in.

## API

| Function | What it does |
| --- | --- |
| `getMethods(client, checkoutId)` | Returns `methods`, `livemode`, and `storedPaymentMethods`. If Saleor offers no MONEI configuration, `livemode` is undefined. |
| `startPayment(client, options)` | Starts a Saleor transaction. Pass `checkoutId`, `method`, `flow`, and an absolute HTTPS `returnUrl`. The app uses that URL after success, failure, or cancellation. |
| `payHosted(result)` | Sends the browser to the MONEI page. Call it when the result contains a `redirectUrl`. |
| `mountOnsite(result, element, { method, language })` | Adds a MONEI component to the given element for one payment attempt. Pass `language` if you want to set the language. |
| `confirmStoredCard(result)` | Starts any required confirmation for a saved card in the onsite flow. |
| `finish(client, transactionId)` | Calls Saleor to check the transaction. Call it after an onsite attempt or when the browser returns from a redirect. |
| `deleteStoredCard(client, channelSlug, card.id)` | Deletes a saved card. Pass its Saleor `id`. |

Use `"hosted"` or `"onsite"` for `flow`. The method IDs are `card`, `bizum`, `paypal`, `applePay`, `googlePay`, `mbway`, and `multibanco`. Use the hosted flow for MB WAY and Multibanco.

### Read the result

`startPayment` and `finish` return a `PaymentResult`. It includes the Saleor `transactionId` and a Saleor event type in `result`. It can include a `paymentId`, `redirectUrl`, or `message`. Save the `transactionId` before you redirect or mount the component. An onsite challenge can also redirect the buyer.

If the app cannot determine the payment status, it returns `pending: true`. `startPayment` calls `finish` automatically on this response. `finish` rechecks every three seconds for up to two minutes. If it still returns `pending: true`, keep the transaction ID. Show a pending message and check the same transaction later.

An `ACTION_REQUIRED` result without the `pending` flag can indicate that the buyer still has an action to complete. If a hosted result gives you a `redirectUrl`, let the buyer open that page again.

## Checkout example

Start with a Saleor checkout that contains the items, buyer details, and delivery method if required. The example uses its ID in the `checkout` query parameter. Replace the Saleor API URL with your own. The example uses a `sessionStorage` token for the signed-in buyer. Use your storefront's authentication in production.

Add these elements to the checkout page.

```html
<div id="payments"></div>
<div id="widget"></div>
<p id="status" role="status"></p>
```

Run this TypeScript on that page. It offers hosted payments and onsite payments. It uses the same page as the return URL.

```ts
import {
  finish, getMethods, mountOnsite, payHosted, startPayment,
  type GraphqlClient, type PaymentMethod, type PaymentResult,
} from "@monei-js/saleor";

const client: GraphqlClient = async <Data>(
  query: string, variables: Record<string, unknown>,
) => {
  const token = sessionStorage.getItem("saleorBuyer");
  const response = await fetch("https://saleor.example.test/graphql/", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ query, variables }),
  });
  const result = await response.json() as { data?: Data; errors?: { message: string }[] };
  if (!response.ok || result.errors?.length || !result.data) {
    throw new Error(result.errors?.[0]?.message ?? "Could not reach Saleor.");
  }
  return result.data;
};

const returnUrl = new URL(location.href);
const checkoutId = returnUrl.searchParams.get("checkout") ?? "";
if (!checkoutId) throw new Error("Missing checkout ID.");

const key = `monei:${checkoutId}`;
const payments = document.querySelector<HTMLElement>("#payments")!;
const widget = document.querySelector<HTMLElement>("#widget")!;
const status = document.querySelector<HTMLElement>("#status")!;

function button(label: string, action: () => Promise<void>) {
  const control = document.createElement("button");
  control.type = "button";
  control.textContent = label;
  control.onclick = () => {
    const buttons = payments.querySelectorAll("button");
    buttons.forEach((element) => { element.disabled = true; });
    void action().catch(showError).finally(() => {
      buttons.forEach((element) => { element.disabled = false; });
    });
  };
  payments.append(control);
}

function showError(error: unknown) {
  status.textContent = error instanceof Error ? error.message : "Could not check the payment.";
}

async function completeCheckout() {
  const { checkoutComplete } = await client<{
    checkoutComplete: {
      order: { id: string; number: string } | null;
      errors: { message: string }[];
    };
  }>(`
    mutation CompleteCheckout($id: ID!) {
      checkoutComplete(id: $id) {
        order { id number }
        errors { message }
      }
    }
  `, { id: checkoutId });

  if (!checkoutComplete.order) {
    throw new Error(checkoutComplete.errors[0]?.message ?? "Saleor did not return an order.");
  }

  sessionStorage.removeItem(key);
  status.textContent = `Order ${checkoutComplete.order.number}`;
}

async function showResult(result: PaymentResult, flow: "hosted" | "onsite") {
  payments.replaceChildren();
  if (result.pending) {
    status.textContent = "Payment pending.";
    button("Check payment", async () => {
      await showResult(await finish(client, result.transactionId), flow);
    });
  } else if (result.result === "CHARGE_SUCCESS" || result.result === "AUTHORIZATION_SUCCESS") {
    status.textContent = "Payment confirmed.";
    button("Complete checkout", completeCheckout);
  } else if (flow === "hosted" && result.redirectUrl) {
    status.textContent = "Complete the payment on the MONEI page.";
    button("Open payment page", async () => payHosted(result));
  } else {
    status.textContent = result.message ?? result.result;
    if (result.result.endsWith("_FAILURE")) {
      sessionStorage.removeItem(key);
      await showMethods();
    } else {
      button("Check payment", async () => {
        await showResult(await finish(client, result.transactionId), flow);
      });
    }
  }
}

async function pay(method: PaymentMethod, flow: "hosted" | "onsite") {
  returnUrl.searchParams.set("flow", flow);
  history.replaceState(null, "", returnUrl);
  const start = await startPayment(client, {
    checkoutId,
    method,
    flow,
    returnUrl: returnUrl.href,
  });

  sessionStorage.setItem(key, start.transactionId);
  payments.replaceChildren();
  if (flow === "hosted" && start.redirectUrl) {
    payHosted(start);
    return;
  }
  if (flow === "onsite" && start.paymentId && start.result.endsWith("_ACTION_REQUIRED") &&
      method !== "mbway" && method !== "multibanco") {
    await mountOnsite(start, widget, { method });
    await showResult(await finish(client, start.transactionId), flow);
    return;
  }
  await showResult(start, flow);
}

async function showMethods() {
  const { methods } = await getMethods(client, checkoutId);
  if (!methods.length) status.textContent = "No MONEI payment methods are available.";
  for (const method of methods) {
    button(`Hosted ${method}`, () => pay(method, "hosted"));
    if (method !== "mbway" && method !== "multibanco") {
      button(`Onsite ${method}`, () => pay(method, "onsite"));
    }
  }
}

const transactionId = sessionStorage.getItem(key);
const flow = returnUrl.searchParams.get("flow") === "onsite" ? "onsite" : "hosted";
void (transactionId
  ? finish(client, transactionId).then((result) => showResult(result, flow))
  : showMethods()
).catch(showError);
```

Use `checkoutComplete` when Saleor shows enough charged or authorized funds to create the order. The channel's automatic completion setting also lets Saleor create the order if the buyer leaves the page. Its default delay is 30 minutes. If Saleor already completed the checkout, show the existing order.

For an example that also creates the checkout and sets the delivery method, see the [test storefront](https://github.com/MONEI/saleor-monei/blob/HEAD/e2e/storefront/main.ts).

## Saved cards

Use the signed-in checkout owner's client. Start a card payment with `saveCard: true` to ask MONEI to save the card on success. Use `getMethods` to list the buyer's saved cards.

To pay with a saved card, set `method: "card"` and pass the card's `paymentMethodId` as `storedPaymentMethodId` to `startPayment`. For an onsite payment, save the transaction ID and call `confirmStoredCard(result)` in place of `mountOnsite`. Then call `finish(client, result.transactionId)`.

To delete a card, call `deleteStoredCard(client, channelSlug, card.id)`. Saleor clears its cached list after a successful charge, authorization, or deletion. At other times the list can be up to five minutes old.

## Content Security Policy

For onsite payments, add `https://js.monei.com` to `script-src` and `frame-src`. Add `https://api.monei.com` to `connect-src`. Keep your storefront's Saleor API origin in `connect-src`.

Allow the inline styles that the MONEI components use. For onsite PayPal, also allow the origins that the PayPal JavaScript SDK uses. See the [PayPal Content Security Policy guide](https://developer.paypal.com/sdk/js/csp/).

## Onsite Apple Pay

1. Download the MONEI domain association file. See [Register Apple Pay domain](https://docs.monei.com/apis/rest/apple-pay-domain-register/).
2. Serve the file at `/.well-known/apple-developer-merchantid-domain-association` on your HTTPS storefront. The URL must return HTTP 200 with the file content.
3. In Saleor Dashboard, open **MONEI**. Select **Register Apple Pay domain** on the configuration for your channel.
4. Enter the storefront hostname without a scheme, port, or path. Submit it to register the domain with MONEI.
