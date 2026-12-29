import { z } from "zod";

const httpUrl = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = URL.parse(value);
  return url && !url.username && !url.password && !url.search && !url.hash;
}, "Expected an HTTP URL without credentials, a query string, or a fragment");

const defaultConnectUrl = "https://oauth.monei.com";
const moneiHosts = ["saleor.monei.com", "saleor.monei-dev.com"];

const schema = z
  .object({
    STAGE: z.string().regex(/^[a-z0-9-]+$/),
    PUBLIC_BASE_URL: httpUrl.transform((value) => value.replace(/\/+$/, "")),
    MONEI_CONNECT_URL: httpUrl.default(defaultConnectUrl),
    AWS_REGION: z.string().min(1),
    DYNAMODB_ENDPOINT: httpUrl.optional(),
    ALLOW_HTTP: z.enum(["true", "false"]).optional(),
    LOCAL_SALEOR_API_URL: httpUrl.optional(),
    ENCRYPTION_KEY: z.string().optional(),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  })
  .superRefine((env, ctx) => {
    if (env.STAGE === "local") {
      if (!env.ENCRYPTION_KEY || !/^[\w-]{43}$/.test(env.ENCRYPTION_KEY)) {
        ctx.addIssue({
          code: "custom",
          path: ["ENCRYPTION_KEY"],
          message: "STAGE=local requires a base64url-encoded 32-byte encryption key",
        });
      }
      if (
        env.LOCAL_SALEOR_API_URL &&
        (env.ALLOW_HTTP !== "true" || URL.parse(env.LOCAL_SALEOR_API_URL)?.protocol !== "http:")
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["LOCAL_SALEOR_API_URL"],
          message: "Expected a local HTTP Saleor URL with ALLOW_HTTP=true",
        });
      }
      return;
    }

    for (const key of ["ALLOW_HTTP", "ENCRYPTION_KEY", "LOCAL_SALEOR_API_URL"] as const) {
      if (env[key] !== undefined) {
        ctx.addIssue({ code: "custom", path: [key], message: "Only allowed with STAGE=local" });
      }
    }
    if (URL.parse(env.PUBLIC_BASE_URL)?.protocol !== "https:") {
      ctx.addIssue({ code: "custom", path: ["PUBLIC_BASE_URL"], message: "HTTPS is required" });
    }
  })
  .transform((env) => ({ ...env, ALLOW_HTTP: env.ALLOW_HTTP === "true" }));

export type Env = z.output<typeof schema>;

/** The default Connect broker accepts only the hosts of the app that MONEI runs. */
export function canUseConnect({
  PUBLIC_BASE_URL,
  MONEI_CONNECT_URL,
}: Pick<Env, "PUBLIC_BASE_URL" | "MONEI_CONNECT_URL">) {
  return (
    new URL(MONEI_CONNECT_URL).origin !== defaultConnectUrl ||
    moneiHosts.includes(new URL(PUBLIC_BASE_URL).hostname)
  );
}

export function readEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return schema.parse(source);
}
