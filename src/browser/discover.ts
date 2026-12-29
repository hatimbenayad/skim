import { accessSync, constants } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";

export type BrowserBrand = "chrome" | "edge" | "brave" | "chromium" | "custom";

export interface DiscoveredBrowser {
  path: string;
  brand: BrowserBrand;
  source: "env" | "system-path" | "which";
}

export interface DiscoverOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (candidate: string) => boolean;
  whichLookup?: (binary: string) => string | null;
}

function defaultExists(candidate: string): boolean {
  try {
    accessSync(candidate, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultWhich(binary: string, platform: NodeJS.Platform): string | null {
  const cmd = platform === "win32" ? "where" : "which";
  try {
    const out = execFileSync(cmd, [binary], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000,
    });
    const first = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0);
    return first ?? null;
  } catch {
    return null;
  }
}

function inferBrand(binPath: string): BrowserBrand {
  const lower = binPath.toLowerCase();
  if (lower.includes("msedge") || lower.includes("edge")) return "edge";
  if (lower.includes("brave")) return "brave";
  if (lower.includes("chromium")) return "chromium";
  if (lower.includes("chrome")) return "chrome";
  return "custom";
}

function candidatePathsFor(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Array<{ path: string; brand: BrowserBrand }> {
  if (platform === "win32") {
    const pf = env["PROGRAMFILES"] || "C:\\Program Files";
    const pf86 = env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const local = env["LOCALAPPDATA"] || "";
    const out: Array<{ path: string; brand: BrowserBrand }> = [
      { path: path.win32.join(pf, "Google", "Chrome", "Application", "chrome.exe"), brand: "chrome" },
      { path: path.win32.join(pf86, "Google", "Chrome", "Application", "chrome.exe"), brand: "chrome" },
      { path: path.win32.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"), brand: "edge" },
      { path: path.win32.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"), brand: "edge" },
      { path: path.win32.join(pf, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"), brand: "brave" },
      { path: path.win32.join(pf86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"), brand: "brave" },
    ];
    if (local) {
      out.push(
        { path: path.win32.join(local, "Google", "Chrome", "Application", "chrome.exe"), brand: "chrome" },
        { path: path.win32.join(local, "Microsoft", "Edge", "Application", "msedge.exe"), brand: "edge" },
        { path: path.win32.join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"), brand: "brave" },
        { path: path.win32.join(local, "Chromium", "Application", "chrome.exe"), brand: "chromium" },
      );
    }
    return out;
  }

  if (platform === "darwin") {
    return [
      { path: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", brand: "chrome" },
      { path: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", brand: "edge" },
      { path: "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", brand: "brave" },
      { path: "/Applications/Chromium.app/Contents/MacOS/Chromium", brand: "chromium" },
      { path: "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary", brand: "chrome" },
    ];
  }

  return [
    { path: "/usr/bin/google-chrome", brand: "chrome" },
    { path: "/usr/bin/google-chrome-stable", brand: "chrome" },
    { path: "/usr/bin/chromium", brand: "chromium" },
    { path: "/usr/bin/chromium-browser", brand: "chromium" },
    { path: "/snap/bin/chromium", brand: "chromium" },
    { path: "/usr/bin/microsoft-edge", brand: "edge" },
    { path: "/usr/bin/microsoft-edge-stable", brand: "edge" },
    { path: "/usr/bin/brave-browser", brand: "brave" },
  ];
}

const PATH_BINARIES: Record<string, Array<{ bin: string; brand: BrowserBrand }>> = {
  win32: [
    { bin: "chrome.exe", brand: "chrome" },
    { bin: "msedge.exe", brand: "edge" },
    { bin: "brave.exe", brand: "brave" },
  ],
  darwin: [
    { bin: "google-chrome", brand: "chrome" },
    { bin: "chromium", brand: "chromium" },
  ],
  linux: [
    { bin: "google-chrome", brand: "chrome" },
    { bin: "google-chrome-stable", brand: "chrome" },
    { bin: "chromium", brand: "chromium" },
    { bin: "chromium-browser", brand: "chromium" },
    { bin: "microsoft-edge", brand: "edge" },
    { bin: "brave-browser", brand: "brave" },
  ],
};

/**
 * Discovers a locally installed Chromium-family browser without downloading 300MB binaries.
 * Honors `SKIM_CHROME_PATH` override first.
 */
export function discoverBrowser(options: DiscoverOptions = {}): DiscoveredBrowser | null {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? defaultExists;
  const whichLookup = options.whichLookup ?? ((bin: string) => defaultWhich(bin, platform));

  const envOverride = env["SKIM_CHROME_PATH"]?.trim();
  if (envOverride) {
    if (!exists(envOverride)) {
      throw new Error(`SKIM_CHROME_PATH points to a non-existent binary: ${envOverride}`);
    }
    return {
      path: envOverride,
      brand: inferBrand(envOverride),
      source: "env",
    };
  }

  for (const candidate of candidatePathsFor(platform, env)) {
    if (exists(candidate.path)) {
      return {
        path: candidate.path,
        brand: candidate.brand,
        source: "system-path",
      };
    }
  }

  const bins = PATH_BINARIES[platform] ?? PATH_BINARIES["linux"] ?? [];
  for (const item of bins) {
    const found = whichLookup(item.bin);
    if (found && exists(found)) {
      return {
        path: found,
        brand: item.brand,
        source: "which",
      };
    }
  }

  return null;
}
