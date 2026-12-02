import { exportJWK, FlattenedSign, generateKeyPair } from "jose";

export async function createSaleorWebhookSigner(saleorApiUrl: string) {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const kid = "saleor-webhook-test";
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid, alg: "RS256" }] };

  return {
    jwks,
    async request(event: string, payload: unknown): Promise<RequestInit> {
      const body = JSON.stringify(payload);
      const { protected: header, signature } = await new FlattenedSign(
        new TextEncoder().encode(body),
      )
        .setProtectedHeader({ alg: "RS256", kid, b64: false, crit: ["b64"] })
        .sign(privateKey);
      return {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "saleor-api-url": saleorApiUrl,
          "saleor-domain": new URL(saleorApiUrl).host,
          "saleor-event": event.toLowerCase(),
          "saleor-signature": `${header}..${signature}`,
        },
        body,
      };
    },
  };
}
