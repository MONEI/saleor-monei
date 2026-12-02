import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import { createSecrets } from "../../src/crypto/secrets.ts";
import { readEnv } from "../../src/env.ts";

const secrets = createSecrets(
  readEnv({
    STAGE: "local",
    PUBLIC_BASE_URL: "https://app.example.test",
    AWS_REGION: "eu-west-1",
    ENCRYPTION_KEY: randomBytes(32).toString("base64url"),
  }),
);

it("refuses an encrypted credential when one ciphertext byte was altered", async () => {
  const plaintext = "credential fixture";
  const encrypted = await secrets.encrypt(plaintext);
  expect(await secrets.decrypt(encrypted)).toBe(plaintext);

  const [version, iv, payload] = encrypted.split(".");
  const bytes = Buffer.from(payload, "base64url");
  bytes[0] ^= 1;
  await expect(
    secrets.decrypt(`${version}.${iv}.${bytes.toString("base64url")}`),
  ).rejects.toThrow();
});

it("uses a different GCM nonce when the same credential is encrypted twice", async () => {
  const first = await secrets.encrypt("credential fixture");
  const second = await secrets.encrypt("credential fixture");
  expect(first.split(".")[1]).not.toBe(second.split(".")[1]);
});
