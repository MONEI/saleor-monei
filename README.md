<p align="center">
  <a href="https://monei.com">
    <img src="https://assets.monei.com/images/logo.svg" alt="MONEI" width="200" />
  </a>
</p>

<h3 align="center">MONEI Payment App for Saleor</h3>

<p align="center">
  Accept card payments, Bizum, Apple Pay, Google Pay, PayPal, MB WAY, and Multibanco in your Saleor store.
  <br />
  <a href="https://docs.monei.com/e-commerce/saleor/"><strong>Documentation &rarr;</strong></a>
  <br />
  <br />
  <a href="https://github.com/MONEI/saleor-monei/actions/workflows/ci.yaml"><img src="https://github.com/MONEI/saleor-monei/actions/workflows/ci.yaml/badge.svg" alt="CI" /></a>
  <a href="https://opensource.org/licenses/MIT"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <a href="https://github.com/MONEI/saleor-monei/releases"><img src="https://img.shields.io/github/v/release/MONEI/saleor-monei?include_prereleases&label=version" alt="Version" /></a>
</p>

---

## Overview

[MONEI](https://monei.com) is a Payment Institution licensed by the Banco de Espa&ntilde;a (reg. #6911), providing API-first payment infrastructure for online and in-store commerce across Spain and Europe.

This [Saleor App](https://docs.saleor.io/developer/extending/apps/overview) integrates MONEI as a payment gateway, following the [Saleor payment app architecture](https://docs.saleor.io/developer/extending/apps/building-payment-app) and communicating via synchronous webhooks.

## Install the app

The app requires Saleor 3.23 or later in the 3.x series.

1. In Saleor Dashboard, open **Extensions**. Select **Add Extension**. Select **Install from manifest**.
2. Enter the manifest URL `https://saleor.monei.com/api/manifest`. MONEI hosts this app. If you host the app yourself, use `<PUBLIC_BASE_URL>/api/manifest` (see [Self-hosting](#self-hosting)).
3. Approve the installation. Saleor uses the manifest to register the webhooks. The app requests `MANAGE_USERS` to link Saleor users with MONEI customers and to delete the linked customers when a user is deleted.
4. Open **MONEI** in Saleor Dashboard.

## Configure MONEI

1. Select **Add configuration**.
2. Enter a name. Select **Test** or **Live**.
3. Select the payment methods to offer. Enable these methods in your MONEI account.
4. Use one of these methods to supply credentials.
   - On the app that MONEI hosts, select **Connect with MONEI**. Approve access in the MONEI window. The MONEI window and Saleor Dashboard show the result for each mode, for example **Test connected.**
   - Enter a MONEI API key for the selected mode. Select **Save configuration**.
5. In **Channel mappings**, select a configuration for each channel that accepts MONEI payments.

Each channel can use one configuration. Multiple channels can use the same configuration. Unmapped channels offer no MONEI payment methods. The app encrypts saved credentials.

On the app that MONEI hosts, select **Connect with MONEI** or **Reconnect with MONEI** on the row of an existing configuration to connect it. On your own host, select **Edit** and enter a MONEI API key. Connect saves the credentials MONEI supplies for each mode. The configuration's selected mode stays the same.

The app adds the optional **Order ID prefix** to each MONEI `orderId`. Use up to eight letters, digits, underscores, or hyphens. Use different prefixes for stores that share a MONEI account.

The app uses the configuration, mode, and MONEI account of the original payment for later actions. Deleting a configuration removes its channel mappings. The app keeps its credentials for existing payments. If you replace the credentials with those of a different account, restore credentials for the original account before you act on its payments.

If Saleor asks you to review configurations after a reinstall, select **Use these configurations** or **Delete them**. New payments require a confirmed setup and an active channel mapping.

A replacement Saleor instance with the same GraphQL URL, app ID, and signing keys inherits the existing configuration confirmation state. If the configurations were already confirmed, the review prompt can be skipped.

After Saleor rotates its signing keys, re-register the app with Saleor and confirm or delete the existing configurations. The app accepts signatures from the newly registered keys after registration.

The app connects to Saleor over HTTPS using public IP addresses. For local development, set `STAGE=local` and `ALLOW_HTTP=true`. Set `LOCAL_SALEOR_API_URL` to allow a private HTTP address for that exact Saleor GraphQL endpoint and its JWKS URL.

## Take payments

| Payment method | Hosted | Onsite |
| --- | --- | --- |
| Cards, Bizum, PayPal, Apple Pay, Google Pay | Yes | Yes |
| MB WAY, Multibanco | Yes | — |

Hosted checkout sends the buyer to the MONEI payment page. Onsite checkout displays MONEI components in the storefront. Use `@monei-js/saleor` to list methods, start payments, check the result, and manage saved cards. See the [storefront guide](packages/storefront/README.md).

The app reads the payment status from the MONEI API. When MONEI sends a callback, the app checks its signature and fetches the payment. If the signature is unavailable or invalid, the app can fetch only a payment it already has on record for that configuration. The app reports the status from the API to Saleor.

### Complete the checkout

Set `checkoutSettings.automaticCompletion.enabled` to `true` for the channel in Saleor. Saleor can then create the order when the buyer leaves the page. A callback can confirm the funds while the buyer is away. The default delay is 30 minutes. The storefront can call `checkoutComplete` when Saleor shows that the checkout has sufficient charges or authorizations.

### Capture or cancel an authorization

Set the channel's transaction flow to **Authorization** to hold funds for later capture. Bizum, MB WAY, and Multibanco charge immediately even in an authorization channel. These three methods require EUR.

To capture funds, request a charge on the transaction in Saleor. Enter the full amount or a smaller amount if your MONEI account supports partial capture. As in the MONEI plugin for WooCommerce, one partial capture releases the rest of the authorization. Saleor records the charge and the released amount. If MONEI refuses the capture, Saleor shows the reason.

To release the full authorization, cancel the transaction in Saleor. The app supports full cancellation only.

### Refund a payment

In Saleor Dashboard, request a full or partial refund on the transaction. To settle a granted refund, open it and select **Transfer funds**. The app reads the current refund totals from Saleor and MONEI for each request. When they agree, it asks MONEI to refund up to the remaining captured amount. Saleor retries if the app cannot read its current total.

To record a refund you made in MONEI Dashboard, compare the total refunded on the same payment in both dashboards. In Saleor, request a refund for exactly the amount missing from its total. The app records the difference in Saleor without sending another refund to MONEI.

The app shows these messages on the Saleor transaction when it cannot complete the request.

| Message | What to do |
| --- | --- |
| MONEI shows refunded funds that Saleor does not show. The message gives the missing amount. | Request a refund for exactly that amount in Saleor. |
| Saleor shows more refunded than MONEI. | Contact support. |
| A previous refund is still being confirmed. | Wait a few minutes. Check the totals before you try again. |

The app sets a marker for the payment when it sends a refund to MONEI or confirms an existing refund from the totals. After confirmation, the marker blocks other requests on the payment until the app sees that Saleor recorded the refund, for up to one minute. The marker lasts up to ten minutes when MONEI's result is unknown. A retry of the original request can check the totals again. A clear refusal from MONEI clears the marker.

### Saved cards

A signed-in buyer can save a card while paying, pay with it again, or delete it. The buyer must own the checkout to save or reuse a card. MONEI stores the card. The app keeps the payment token on the server. Saved cards are specific to the MONEI account and mode. When a staff member deletes a customer or a buyer deletes their Saleor account, the app tries to delete the linked MONEI customers.

## Limits

- The app supports currencies with exactly two decimal places.
- MONEI sends no callbacks for expired authorizations, captures, voids, or refunds. Saleor can still show an expired authorization as active. A capture request then shows the reason from MONEI if MONEI refuses it. Use [the refund procedure](#refund-a-payment) to record a refund made in MONEI Dashboard.
- Cards, Bizum, Apple Pay, and Google Pay share one order ID per checkout. The duplicate check allows one successful authorization or charge for that ID. A new attempt with one of these methods cancels earlier pending payments that use this order ID. The buyer must use the new payment page or form.
- If you replace an account's credentials, an earlier payment on that account can block a new payment for the same checkout with these methods. Pending payments expire at MONEI. Restore the original account's credentials so the app can verify the earlier payment before allowing another attempt.
- MONEI can accept two payments if both pass the duplicate check before its index updates. Saleor then shows an overcharge. Refund one payment.
- If the checkout total increases after a card, Bizum, or wallet payment, MONEI blocks another payment with these methods. Pay the balance with PayPal, MB WAY, or Multibanco if available. Staff can also refund the first payment.
- MONEI can keep the checkout order ID blocked after a void or full refund. This can occur when Saleor releases funds for an expired checkout. Use PayPal, MB WAY, or Multibanco if available, or start a new checkout.
- PayPal, MB WAY, and Multibanco use a new order ID for each attempt. A buyer can pay an older attempt and then pay on a different attempt. Saleor records both transactions and shows an overcharge. Refund one payment.
- If the app loses the response to a new payment and MONEI leaves it pending, the buyer gets no payment URL. The app waits two minutes for a payment record. When Saleor reports failure, the buyer can try again. The unused payment expires.
- A refund can reach the buyer before MONEI adds it to the payment total. If the app also loses the response, a retry after MONEI's three-second duplicate check can send a second refund.
- If the app fails to link a payment to Saleor and its original credentials are replaced, the app can lose the ability to verify the payment callback. This leaves the payment unlinked.
- End-to-end wallet coverage stops at the payment button. MB WAY and Multibanco have unit tests only because MONEI test mode has no processor for them.
- Connect shows the app hostname in the consent screen and in the default key name. You can rename the key in MONEI Dashboard.
- Uninstalling the app leaves MONEI customers and app records in place. Delete customers in MONEI Dashboard if you no longer need them.

## Self-hosting

Use Node.js 26, Corepack, and the AWS CLI. Configure AWS credentials for the deployment. Grant the deployer permission to create the CloudFormation stack and its resources. The stack uses Lambda, IAM, API Gateway, DynamoDB, S3, CloudFront, CloudWatch, and SNS. Grant access to upload the UI to S3 and to invalidate the CloudFront cache.

Request a public ACM certificate in `us-east-1` for the app hostname. Make sure you can edit the DNS records for that hostname.

In the deployment region, create `/saleor-monei/<stage>/encryption-key` in SSM Parameter Store. Use a random 32-byte value in unpadded base64url. Store it as a `SecureString` with the AWS-managed SSM key. The Lambda functions read this parameter at runtime. Keep the same key across deployments so the app can decrypt existing credentials.

For CodeBuild, set `STAGE` to `dev` or `prod` and grant the build role access to these SSM `String` parameters under `/saleor-monei/<stage>/`. CodeBuild requires `alarm-topic-arn`.

| Parameter suffix | Deployment variable | Value |
| --- | --- | --- |
| `domain` | `APP_DOMAIN` | App hostname covered by the ACM certificate |
| `certificate-arn` | `APP_CERTIFICATE_ARN` | ACM certificate ARN from `us-east-1` |
| `public-base-url` | `PUBLIC_BASE_URL` | HTTPS origin of the app, such as `https://pay.example.com` |
| `alarm-topic-arn` | `ALARM_TOPIC_ARN` | Existing SNS topic for CloudWatch alarms |

For a manual deployment, export `APP_DOMAIN`, `APP_CERTIFICATE_ARN`, and `PUBLIC_BASE_URL`. Set `AWS_DEFAULT_REGION` to the deployment region.

**Connect with MONEI works only on the app that MONEI hosts.** On your own host, the app does not show the Connect buttons. Enter a MONEI API key in the configuration.

All stages use the public Connect broker by default, which accepts only the app that MONEI hosts. Set `MONEI_CONNECT_URL` to use a different broker. The app then shows the Connect buttons on any host. For a manual deployment, `ALARM_TOPIC_ARN` is optional. Set it if you have an SNS topic that permits CloudWatch to publish. Otherwise, subscribe to the topic in the stack's `CriticalAlarmTopicArn` output.

```sh
corepack enable pnpm
pnpm install --frozen-lockfile
pnpm --dir service exec osls deploy --stage prod
pnpm build:ui
```

1. Upload `service/ui/dist` to the stack's `UiBucketName`. Upload `index.html` last with `Cache-Control: no-cache`.
2. Invalidate `/` and `/index.html` on `UiDistributionId`.
3. Point the app hostname to `UiDistributionDomain`.
4. Install the app from `<PUBLIC_BASE_URL>/api/manifest`.

## Development

See the Docker commands and test setup in [CONTRIBUTING.md](CONTRIBUTING.md).
