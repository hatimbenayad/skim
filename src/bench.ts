import pc from "picocolors";
import { SkimBrowser, type Viewport } from "./actions.js";
import { reductionPercent } from "./tokenizer.js";

export interface BenchRow {
  url: string;
  rawDomTokens: number;
  axTreeTokens: number;
  skimTokens: number;
  vsDomPct: number;
  vsAxPct: number;
  elapsedMs: number;
}

export async function runBenchmark(
  urls: string[],
  options: { maxTokens?: number; cdpUrl?: string; viewport?: Viewport } = {},
): Promise<BenchRow[]> {
  const browser = new SkimBrowser({
    cdpUrl: options.cdpUrl,
    maxTokens: options.maxTokens ?? 500,
    viewport: options.viewport,
  });

  const rows: BenchRow[] = [];
  try {
    for (const url of urls) {
      const t0 = Date.now();
      const { pageId, compiled } = await browser.open(url, {
        maxTokens: options.maxTokens ?? 500,
        viewport: options.viewport,
      });
      const axTokens = await browser.getFullAxTreeTokens(pageId);
      const elapsedMs = Date.now() - t0;
      await browser.closePage(pageId);

      rows.push({
        url,
        rawDomTokens: compiled.rawTokens,
        axTreeTokens: axTokens,
        skimTokens: compiled.tokens,
        vsDomPct: reductionPercent(compiled.rawTokens, compiled.tokens),
        vsAxPct: axTokens > 0 ? reductionPercent(axTokens, compiled.tokens) : 0,
        elapsedMs,
      });
    }
  } finally {
    await browser.closeAll();
  }

  return rows;
}

export function formatBenchMarkdown(rows: BenchRow[]): string {
  const lines = [
    "| URL | Raw DOM Tokens | Full AX Tree Tokens | `skim` Tokens | Reduction vs DOM | Reduction vs AX | Latency |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const r of rows) {
    const axCol = r.axTreeTokens > 0 ? r.axTreeTokens.toLocaleString("en-US") : "n/a";
    const axPct = r.axTreeTokens > 0 ? `-${r.vsAxPct.toFixed(1)}%` : "n/a";
    lines.push(
      `| ${r.url} | ${r.rawDomTokens.toLocaleString("en-US")} | ${axCol} | **${r.skimTokens}** | **-${r.vsDomPct.toFixed(1)}%** | ${axPct} | ${r.elapsedMs}ms |`,
    );
  }
  return lines.join("\n");
}

export function formatBenchAnsi(rows: BenchRow[]): string {
  const header = `${pc.bold(pc.blue("skim benchmark"))} ${pc.dim("— Raw DOM vs Full AX Tree vs skim")}`;
  const sep = pc.dim("─".repeat(88));
  const lines = [header, sep];
  for (const r of rows) {
    const domStr = `${r.rawDomTokens.toLocaleString("en-US")} tok`;
    const axStr = r.axTreeTokens > 0 ? `${r.axTreeTokens.toLocaleString("en-US")} tok` : "n/a";
    const skimStr = pc.bold(pc.yellow(`${r.skimTokens} tok`));
    const saved = pc.bold(pc.blue(`-${r.vsDomPct.toFixed(1)}%`));
    lines.push(`${pc.bold(r.url)}`);
    lines.push(`  raw DOM: ${pc.dim(domStr)}  |  AX tree: ${pc.dim(axStr)}  |  skim: ${skimStr} (${saved})  ${pc.dim(`${r.elapsedMs}ms`)}`);
  }
  lines.push(sep);
  return lines.join("\n");
}
