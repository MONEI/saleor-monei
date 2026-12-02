export type GraphqlClient = <Data>(
  query: string,
  variables: Record<string, unknown>,
) => Promise<Data>;

export const gatewayId = "com.monei.saleor";

export type PaymentMethod =
  | "card"
  | "bizum"
  | "paypal"
  | "applePay"
  | "googlePay"
  | "mbway"
  | "multibanco";

export const initializeGateway = `
  mutation MoneiInitializeGateway($id: ID!, $gateways: [PaymentGatewayToInitialize!]!) {
    paymentGatewayInitialize(id: $id, paymentGateways: $gateways) {
      gatewayConfigs { id data errors { code message } }
      errors { code message }
    }
  }
`;

export const listStoredMethods = `
  query MoneiStoredMethods($id: ID!) {
    checkout(id: $id) {
      storedPaymentMethods {
        id
        gateway { id }
        paymentMethodId
        name
        type
        supportedPaymentFlows
        creditCardInfo { brand lastDigits expMonth expYear }
      }
    }
  }
`;

export const requestStoredMethodDelete = `
  mutation MoneiDeleteStoredCard($id: ID!, $channel: String!) {
    storedPaymentMethodRequestDelete(id: $id, channel: $channel) {
      result
      errors { code message }
    }
  }
`;

const sessionResult = `
  transaction { id }
  transactionEvent { type message }
  data
  errors { code message }
`;

export const initializeTransaction = `
  mutation MoneiInitializeTransaction($id: ID!, $gateway: PaymentGatewayToInitialize!) {
    transactionInitialize(id: $id, paymentGateway: $gateway) { ${sessionResult} }
  }
`;

export const processTransaction = `
  mutation MoneiProcessTransaction($id: ID!) {
    transactionProcess(id: $id) { ${sessionResult} }
  }
`;

type MutationError = { code: string; message: string | null };

export function checkErrors(errors?: MutationError[] | null) {
  if (errors?.length) {
    throw new Error(errors.map(({ code, message }) => message || code).join("; "));
  }
}

type SessionData = { pending?: boolean; paymentId?: string; redirectUrl?: string } | null;

export type SessionResponse = {
  transaction: { id: string } | null;
  transactionEvent: { type: string; message: string | null } | null;
  data: SessionData;
  errors: MutationError[];
};
