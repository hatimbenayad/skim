import { describe, expect, it } from "vitest";
import { discoverBrowser } from "../src/index.js";

describe("browser path discovery", () => {
  it("honors SKIM_CHROME_PATH override when path exists", () => {
    const customPath = "/opt/custom/chrome";
    const found = discoverBrowser({
      platform: "linux",
      env: { SKIM_CHROME_PATH: customPath },
      exists: (p) => p === customPath,
      whichLookup: () => null,
    });
    expect(found).toEqual({
      path: customPath,
      brand: "chrome",
      source: "env",
    });
  });

  it("throws a clear error if SKIM_CHROME_PATH points to a missing binary", () => {
    expect(() =>
      discoverBrowser({
        platform: "linux",
        env: { SKIM_CHROME_PATH: "/does/not/exist/chrome" },
        exists: () => false,
        whichLookup: () => null,
      }),
    ).toThrow(/SKIM_CHROME_PATH/);
  });

  it("discovers standard Windows Edge when Chrome is absent", () => {
    const edgePath = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const found = discoverBrowser({
      platform: "win32",
      env: {
        PROGRAMFILES: "C:\\Program Files",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      },
      exists: (p) => p === edgePath,
      whichLookup: () => null,
    });
    expect(found).toEqual({
      path: edgePath,
      brand: "edge",
      source: "system-path",
    });
  });

  it("falls back to PATH lookup on Linux when standard paths are absent", () => {
    const found = discoverBrowser({
      platform: "linux",
      env: {},
      exists: (p) => p === "/nix/store/chromium/bin/chromium",
      whichLookup: (bin) => (bin === "chromium" ? "/nix/store/chromium/bin/chromium" : null),
    });
    expect(found).toEqual({
      path: "/nix/store/chromium/bin/chromium",
      brand: "chromium",
      source: "which",
    });
  });
});
