import { createHash } from "node:crypto";
import type { AuthData } from "@saleor/app-sdk/APL";
import { z } from "zod";

const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);
const jwks = z.object({
  keys: z
    .array(
      z.object({
        kty: z.literal("RSA"),
        n: base64url,
        e: base64url,
        kid: z.string().optional(),
        alg: z.literal("RS256").optional(),
        use: z.literal("sig").optional(),
      }),
    )
    .min(1),
});

export function readSigningKeys(value: unknown) {
  const parsed = jwks.safeParse(value);
  if (!parsed.success) return;
  const { keys } = parsed.data;
  const material = [...new Set(keys.map(({ n, e }) => `${n}.${e}`))].sort();
  return {
    jwks: JSON.stringify(parsed.data),
    fingerprint: createHash("sha256").update(JSON.stringify(material)).digest("base64url"),
  };
}

export function getSigningKeyFingerprint(value?: string) {
  if (!value) return;
  try {
    return readSigningKeys(JSON.parse(value))?.fingerprint;
  } catch {
    return;
  }
}

export function matchesInstallation(
  auth: AuthData,
  installation: { appId: string; signingKeys?: string },
) {
  return (
    auth.appId === installation.appId &&
    (installation.signingKeys === undefined ||
      getSigningKeyFingerprint(auth.jwks) === installation.signingKeys)
  );
}
