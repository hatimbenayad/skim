import { Command } from "commander";
import pc from "picocolors";
import { parseViewport, SkimBrowser } from "./actions.js";
import { formatBenchAnsi, formatBenchMarkdown, runBenchmark } from "./bench.js";
import { discoverBrowser } from "./browser/discover.js";
import { launchOrAttachBrowser } from "./browser/launcher.js";
import { runStdioMcpServer } from "./mcp.js";

const program = new Command();

program
  .name("skim")
  .description("The 500-token browser for AI agents — raw CDP CLI & local MCP server.")
  .version("0.1.0");

program
  .command("open <url>")
  .description("Navigate to <url> and print its deterministic <500-token interactive map")
  .option("--max-tokens <n>", "Hard token budget", "500")
  .option("--viewport <WxH>", "Viewport dimensions", "1280x800")
  .option("--cdp-url <url>", "Attach to an existing Chromium CDP endpoint")
  .option("--json", "Emit structured JSON output")
  .action(async (url: string, opts: { maxTokens: string; viewport: string; cdpUrl?: string; json?: boolean }) => {
    const maxTokens = Number(opts.maxTokens);
    const viewport = parseViewport(opts.viewport);
    const browser = new SkimBrowser({
      cdpUrl: opts.cdpUrl,
      maxTokens,
      viewport,
    });

    try {
      const { compiled } = await browser.open(url, { maxTokens, viewport });
      if (opts.json) {
        process.stdout.write(
          `${JSON.stringify(
            {
              url: compiled.url,
              title: compiled.title,
              tokens: compiled.tokens,
              raw_tokens: compiled.rawTokens,
              reduction_pct: compiled.reductionPct,
              interactive_shown: compiled.interactiveShown,
              interactive_total: compiled.interactiveTotal,
              map: compiled.map,
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write(`${compiled.map}\n\n`);
        const summary = `[skim: ${compiled.tokens} tokens | raw DOM: ${compiled.rawTokens.toLocaleString("en-US")} tokens | -${compiled.reductionPct.toFixed(1)}%]`;
        process.stdout.write(`${pc.blue(summary)}\n`);
      }
    } finally {
      await browser.closeAll();
    }
  });

program
  .command("bench <urls...>")
  .description("Measure raw HTML tokens vs full Accessibility Tree tokens vs skim compiled tokens")
  .option("--max-tokens <n>", "Hard token budget", "500")
  .option("--viewport <WxH>", "Viewport dimensions", "1280x800")
  .option("--cdp-url <url>", "Attach to an existing Chromium CDP endpoint")
  .option("--markdown", "Format output as a shareable Markdown table")
  .action(
    async (
      urls: string[],
      opts: { maxTokens: string; viewport: string; cdpUrl?: string; markdown?: boolean },
    ) => {
      const rows = await runBenchmark(urls, {
        maxTokens: Number(opts.maxTokens),
        cdpUrl: opts.cdpUrl,
        viewport: parseViewport(opts.viewport),
      });
      if (opts.markdown) {
        process.stdout.write(`${formatBenchMarkdown(rows)}\n`);
      } else {
        process.stdout.write(`${formatBenchAnsi(rows)}\n`);
      }
    },
  );

program
  .command("serve")
  .description("Run the local stdio JSON-RPC 2.0 MCP server (2026-07-28 + 2025-11-25)")
  .option("--headless", "Run browser headlessly (default)", true)
  .option("--no-headless", "Show visible browser window")
  .option("--cdp-url <url>", "Attach to an existing Chromium CDP endpoint")
  .option("--max-tokens <n>", "Default hard token budget", "500")
  .action(async (opts: { headless: boolean; cdpUrl?: string; maxTokens: string }) => {
    await runStdioMcpServer({
      headless: opts.headless,
      cdpUrl: opts.cdpUrl,
      maxTokens: Number(opts.maxTokens),
    });
  });

program
  .command("doctor")
  .description("Verify local Chrome/Edge/Brave/Chromium discovery, launch, and CDP handshake")
  .option("--cdp-url <url>", "Test against an existing Chromium CDP endpoint")
  .action(async (opts: { cdpUrl?: string }) => {
    const found = opts.cdpUrl ? null : discoverBrowser();
    if (!opts.cdpUrl) {
      if (!found) {
        process.stderr.write(
          `${pc.red("✗")} No local Chromium-family browser detected. Set SKIM_CHROME_PATH or pass --cdp-url.\n`,
        );
        process.exitCode = 1;
        return;
      }
      process.stdout.write(
        `${pc.blue("✓")} Browser discovered: ${pc.bold(found.brand)} (${found.source}) -> ${found.path}\n`,
      );
    }

    const t0 = Date.now();
    const handle = await launchOrAttachBrowser({ cdpUrl: opts.cdpUrl, headless: true });
    try {
      const version = await handle.cdp.send<{ product?: string; protocolVersion?: string }>(
        "Browser.getVersion",
      );
      const elapsed = Date.now() - t0;
      process.stdout.write(
        `${pc.blue("✓")} CDP WebSocket handshake succeeded in ${pc.yellow(`${elapsed}ms`)}\n`,
      );
      process.stdout.write(
        `  Product:  ${version.product ?? handle.productVersion}\n  Protocol: CDP ${version.protocolVersion ?? "1.3"}\n`,
      );
    } finally {
      await handle.close();
    }
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`${pc.red("skim error:")} ${msg}\n`);
  process.exit(1);
});
