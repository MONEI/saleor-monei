import { createHmac } from "node:crypto";

export const callbackKey = "pk" + "_test_callback_fixture";
export const rawCallback = '{\n  "id": "fixture-payment", "label": "café"\n}';
const timestamp = "1700000000";
// Computed independently of the SDK for the exact UTF-8 bytes above.
export const manualSignature = `t=${timestamp},v1=1499eeecbf78d1d52f0215346fb21c7b2e9d7a776cc574d93009af86faeb985c`;
export const connectSignature = `t=${timestamp},v1=bad,v2=b1a1d0ae7de76a2217273b817d4e9c0bc6ba42c8176242919b22a95fc57d6615`;

export function signCallback(body: string) {
  const digest = createHmac("sha256", callbackKey).update(`${timestamp}.${body}`).digest("hex");
  return `t=${timestamp},v1=${digest}`;
}
