import { once } from "node:events";
import nock from "nock";
import { afterAll, afterEach, beforeAll, vi } from "vitest";
import { createInstallations } from "../../src/db/installations.ts";
import { createNodeServer } from "../../src/entries/http.ts";
import { readEnv } from "../../src/env.ts";
import { createSaleorApp } from "../../src/saleor/app.ts";
import { createSaleorWebhookSigner } from "../support/saleor.ts";
import { useLocalTable } from "./localTable.ts";

export const shop = "https://shop.example.test";
export const saleorApiUrl = `${shop}/graphql/`;
export const appId = "monei-app";
export const env = readEnv({
  STAGE: "local",
  PUBLIC_BASE_URL: "https://app.example.test",
  AWS_REGION: "eu-west-1",
  ENCRYPTION_KEY: "a".repeat(43),
});

export function useWebhookServer() {
  const table = useLocalTable();
  const app = createSaleorApp(table);
  const server = createNodeServer(env, table);
  let origin: string;
  let signer: Awaited<ReturnType<typeof createSaleorWebhookSigner>>;

  async function register(recipient = appId) {
    await app.apl.set({
      appId: recipient,
      saleorApiUrl,
      token: "test-installation",
      jwks: JSON.stringify(signer.jwks),
    });
    await createInstallations(table).register(saleorApiUrl, recipient);
  }

  beforeAll(async () => {
    nock.disableNetConnect();
    nock.enableNetConnect(/^(?:127\.0\.0\.1|localhost|dynamodb-local):\d+$/);
    signer = await createSaleorWebhookSigner(saleorApiUrl);
    await register();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No HTTP test server address");
    origin = `http://127.0.0.1:${address.port}`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    nock.cleanAll();
  });

  afterAll(async () => {
    nock.cleanAll();
    nock.enableNetConnect();
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    await closed;
  });

  return {
    table,
    register,
    request: (path: string, init: RequestInit) => fetch(`${origin}${path}`, init),
    async webhook(event: string, payload: object, signed = true) {
      const request = await signer.request(event.toUpperCase().replaceAll("-", "_"), {
        recipient: { id: appId },
        version: "3.23.50",
        ...payload,
      });
      if (!signed) {
        const headers = new Headers(request.headers);
        headers.delete("saleor-signature");
        request.headers = headers;
      }
      return fetch(`${origin}/api/webhooks/${event}`, request);
    },
  };
}
