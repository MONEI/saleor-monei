import { generateKeyPairSync, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

const path = ".env";
const contents = existsSync(path) ? readFileSync(path, "utf8") : "";
const env = parseEnv(contents);
const entries = [];

if (!env.ENCRYPTION_KEY) {
  entries.push(`ENCRYPTION_KEY=${randomBytes(32).toString("base64url")}`);
}

if (!env.SALEOR_RSA_PRIVATE_KEY) {
  // The API and Celery worker must sign with the same key.
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  entries.push(`SALEOR_RSA_PRIVATE_KEY=${JSON.stringify(pem)}`);
}

if (entries.length) {
  const newline = contents && !contents.endsWith("\n") ? "\n" : "";
  appendFileSync(path, `${newline}${entries.join("\n")}\n`, { mode: 0o600 });
}
