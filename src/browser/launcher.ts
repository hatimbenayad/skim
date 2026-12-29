import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { CdpClient } from "./cdp.js";
import { discoverBrowser, type DiscoveredBrowser } from "./discover.js";

export interface LaunchOptions {
  headless?: boolean;
  cdpUrl?: string;
  chromePath?: string;
  startupTimeoutMs?: number;
}

export interface BrowserHandle {
  cdp: CdpClient;
  wsEndpoint: string;
  httpEndpoint: string;
  browserInfo: DiscoveredBrowser | null;
  productVersion: string;
  attached: boolean;
  close: () => Promise<void>;
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to allocate ephemeral TCP port"));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function fetchJsonVersion(
  httpBase: string,
  timeoutMs: number,
): Promise<{ webSocketDebuggerUrl: string; Browser: string }> {
  const deadline = Date.now() + timeoutMs;
  const endpoint = `${httpBase.replace(/\/+$/, "")}/json/version`;
  let lastErr: unknown;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(endpoint, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const data = (await res.json()) as { webSocketDebuggerUrl?: string; Browser?: string };
        if (data.webSocketDebuggerUrl) {
          return {
            webSocketDebuggerUrl: data.webSocketDebuggerUrl,
            Browser: data.Browser ?? "Chromium",
          };
        }
      }
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  throw new Error(
    `Browser CDP endpoint did not respond at ${endpoint} within ${timeoutMs}ms` +
      (lastErr ? `: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}` : ""),
  );
}

/**
 * Launches a local Chromium-family browser on an ephemeral debugging port,
 * or attaches directly to an already-running browser via `--cdp-url`.
 */
export async function launchOrAttachBrowser(options: LaunchOptions = {}): Promise<BrowserHandle> {
  const timeoutMs = options.startupTimeoutMs ?? 12_000;

  if (options.cdpUrl) {
    const httpEndpoint = options.cdpUrl.replace(/\/+$/, "");
    const version = await fetchJsonVersion(httpEndpoint, timeoutMs);
    const cdp = await CdpClient.connect(version.webSocketDebuggerUrl, timeoutMs);
    return {
      cdp,
      wsEndpoint: version.webSocketDebuggerUrl,
      httpEndpoint,
      browserInfo: null,
      productVersion: version.Browser,
      attached: true,
      close: async () => {
        cdp.close();
      },
    };
  }

  const browserInfo = options.chromePath
    ? { path: options.chromePath, brand: "custom" as const, source: "env" as const }
    : discoverBrowser();

  if (!browserInfo) {
    throw new Error(
      "No local Chrome, Edge, Brave, or Chromium binary found. Install one or set SKIM_CHROME_PATH / --cdp-url.",
    );
  }

  const port = await allocateFreePort();
  const userDataDir = mkdtempSync(path.join(os.tmpdir(), "skim-profile-"));
  const headless = options.headless ?? true;

  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-translate",
    "--disable-gpu",
    "--mute-audio",
    "--metrics-recording-only",
    "--window-size=1280,800",
    "about:blank",
  ];

  if (headless) {
    args.unshift("--headless=new");
  }

  const child: ChildProcess = spawn(browserInfo.path, args, {
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: true,
  });

  const httpEndpoint = `http://127.0.0.1:${port}`;
  let cdp: CdpClient;
  let version: { webSocketDebuggerUrl: string; Browser: string };

  try {
    version = await fetchJsonVersion(httpEndpoint, timeoutMs);
    cdp = await CdpClient.connect(version.webSocketDebuggerUrl, timeoutMs);
  } catch (err) {
    try {
      child.kill();
    } catch {
      // ignore
    }
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try {
      await cdp.send("Browser.close", {}, undefined, 1500);
    } catch {
      // ignore
    }
    cdp.close();
    if (!child.killed) {
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    // Give Windows a short moment to release file handles before cleaning profile dir
    await new Promise((r) => setTimeout(r, 150));
    try {
      rmSync(userDataDir, { recursive: true, force: true });
    } catch {
      // best-effort temp cleanup
    }
  };

  return {
    cdp,
    wsEndpoint: version.webSocketDebuggerUrl,
    httpEndpoint,
    browserInfo,
    productVersion: version.Browser,
    attached: false,
    close,
  };
}
