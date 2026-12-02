import { expect, it } from "vitest";
import { verifyCallbackSignature } from "../../src/monei/signature.ts";
import {
  callbackKey,
  connectSignature,
  manualSignature,
  rawCallback,
} from "../support/moneiCallback.ts";

const testCredential = { key: callbackKey };
const manualConfig = { mode: "test", credentials: { test: testCredential } } as const;

it("uses the manual key to verify v1", () => {
  expect(verifyCallbackSignature(rawCallback, manualSignature, manualConfig)).toEqual(["test"]);
});

it("uses the Connect secret for v2 when v1 does not match the key", () => {
  const test = { key: "mk" + "_test_callback_fixture", secret: "mk" + "sec_callback_fixture" };
  expect(
    verifyCallbackSignature(rawCallback, connectSignature, { mode: "test", credentials: { test } }),
  ).toEqual(["test"]);
});

it("still finds the test key in a config holding a live credential", () => {
  const credentials = { live: { key: "pk" + "_live_callback_fixture" }, test: testCredential };
  expect(
    verifyCallbackSignature(rawCallback, manualSignature, { mode: "live", credentials }),
  ).toEqual(["test"]);
});

it("handles an SDK parse error as unsigned", () => {
  expect(verifyCallbackSignature(rawCallback, "t=1700000000,v1", manualConfig)).toEqual([]);
});
