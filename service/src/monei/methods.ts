export const paymentMethods = [
  "card",
  "bizum",
  "paypal",
  "applePay",
  "googlePay",
  "mbway",
  "multibanco",
] as const;

export type PaymentMethod = (typeof paymentMethods)[number];

export const paymentMethodRules: Record<
  PaymentMethod,
  { hostedOnly?: boolean; saleOnly?: boolean; perAttempt?: boolean }
> = {
  card: {},
  bizum: { saleOnly: true },
  paypal: { perAttempt: true },
  applePay: {},
  googlePay: {},
  mbway: { hostedOnly: true, saleOnly: true, perAttempt: true },
  multibanco: { hostedOnly: true, saleOnly: true, perAttempt: true },
};
