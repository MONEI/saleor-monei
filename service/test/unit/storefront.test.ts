import { expect, expectTypeOf, it } from "vitest";
import {
  gatewayId,
  type PaymentMethod as StorefrontPaymentMethod,
} from "../../../packages/storefront/src/graphql.ts";
import type { paymentMethods } from "../../src/monei/methods.ts";
import { APP_IDENTIFIER } from "../../src/saleor/app.ts";

it("uses the Saleor app identifier and payment methods in the storefront", () => {
  expect(gatewayId).toBe(APP_IDENTIFIER);
  expectTypeOf<StorefrontPaymentMethod>().toEqualTypeOf<(typeof paymentMethods)[number]>();
});
