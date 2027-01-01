import { describe, expect, it } from "vite-plus/test";
import { isPublicAddress } from "./address";
import { refusal } from "./net";

describe("isPublicAddress", () => {
  it.each([
    "8.8.8.8",
    "208.80.154.224",
    "172.32.0.1",
    "100.128.0.1",
    "2a02:ec80:300:ed1a::1",
    "[2606:4700::1111]",
  ])("allows %s", (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });
});

describe("refusal", () => {
  it.each([
    ["http://example.com/a.png", "only https links can be fetched"],
    ["https://user:pw@example.com/a.png", "links with credentials can't be fetched"],
    ["https://example.com:8443/a.png", "only the standard https port is allowed"],
    ["https://127.0.0.1/a.png", "127.0.0.1 is not on the public internet"],
    ["https://[::1]/a.png", "::1 is not on the public internet"],
    ["https://2130706433/a.png", "127.0.0.1 is not on the public internet"],
  ])("refuses %s", (url, reason) => {
    expect(refusal(new URL(url))).toBe(reason);
  });
});
