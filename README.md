# skim

[![CI](https://github.com/hatimbenayad/skim/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/hatimbenayad/skim/actions/workflows/ci.yml)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-2563eb.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**The 500-Token Browser for AI Agents** — a zero-bloat raw Chrome DevTools Protocol (CDP) CLI and local `stdio` MCP server that cuts webpage token overhead by **95%+**.

![skim raw CDP annotated screenshot and <500-token compiled map](docs/demo.png)

Standard browser MCP servers dump 15,000–35,000 tokens of raw DOM or verbose accessibility trees on every page load and require downloading 300MB+ browser bundles. `skim` connects directly to your already-installed **Chrome, Edge, Brave, or Chromium** over native Node `WebSocket` CDP and deterministically compiles any live page into a **`<500`-token interactive map** with numbered element handles (`[1]`, `[2]`, …).

---

## Verified Token Reduction Benchmark

Measured deterministically via `gpt-tokenizer` on realistic multi-section web pages (default `--max-tokens 500`):

| Page Fixture | Raw HTML Tokens | `skim` Compiled Tokens | Reduction |
| :--- | ---: | ---: | ---: |
| **E-Commerce Catalog** (65 products + SVG icons + scripts + cookie banner) | ~16,400 | **<= 500** | **-97.0%+** |
| **SaaS Deployments Dashboard** (80 live rows + inline telemetry payload) | ~12,200 | **<= 500** | **-95.9%+** |
| **Workspace Login Form** (CSS boilerplate + accessible inputs) | ~2,600 | **~90** | **-96.5%+** |

Run your own benchmark against any live URL:

```bash
skim bench https://news.ycombinator.com https://github.com --markdown
```

---

## Quickstart

### Build & Link Locally (Node 20+, Zero Browser Downloads)

```bash
git clone https://github.com/hatimbenayad/skim.git
cd skim
npm ci && npm run build && npm link
```

### 1. Verify Local Browser & Raw CDP Handshake

```bash
skim doctor
```

### 2. Inspect Any Webpage in `<500` Tokens

```bash
skim open https://news.ycombinator.com
```

Example output:

```text
URL: https://example.com/login
TITLE: Sign in
INTERACTIVE:
[1] input[email] "Email address" (required)
[2] input[password] "Password" (required)
[3] button "Sign in"
[4] link "Forgot password?" -> /reset
CONTENT:
# Sign in to your workspace
Enter your credentials to continue.

[skim: 64 tokens | raw DOM: 2,610 tokens | -97.5%]
```

### 3. Connect as a Local MCP Server (Claude Code, Cursor, Codex, Antigravity)

Add to `.mcp.json` or `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "skim": {
      "command": "skim",
      "args": ["serve", "--max-tokens", "500"]
    }
  }
}
```

---

## MCP Tools (`skim serve`)

Implements strict newline-delimited `stdio` JSON-RPC 2.0 supporting both **`2026-07-28`** (`server/discover`, stateless explicit `page_id` handles) and backwards-compatible **`2025-11-25`** (`initialize`). All diagnostics go strictly to `stderr`.

| Tool | Arguments | Purpose |
| :--- | :--- | :--- |
| **`skim_open`** | `url`, `max_tokens?` | Navigate to URL, return `{ page_id, url, title, tokens, map }` |
| **`skim_click`** | `page_id`, `ref` | Click `[ref]` via CDP mouse events, return updated map |
| **`skim_type`** | `page_id`, `ref`, `text`, `submit?` | Focus `[ref]`, insert text, optionally press Enter |
| **`skim_scroll`** | `page_id`, `direction: "down"\|"up"` | Scroll one viewport and re-compile fresh map |
| **`skim_screenshot`** | `page_id`, `annotate?: true` | Capture compressed JPEG with `[1]`, `[2]` overlay badges |
| **`skim_close`** | `page_id` | Close browser tab cleanly |

---

## Architecture

- **Zero Playwright / Puppeteer Runtime:** Auto-discovers Chrome, Edge, Brave, or Chromium (`SKIM_CHROME_PATH` override or `--cdp-url http://127.0.0.1:9222`) and communicates via Node's built-in `WebSocket` + `fetch`.
- **Deterministic Compiler (`src/compiler.ts`):** Strips scripts, styles, SVGs, hidden nodes, and cookie consent banners; sorts viewport-visible interactive nodes first; stamps `data-skim-ref`; enforces a hard BPE token ceiling (~60% interactive / ~40% content) with whole-line truncation.

## License

[MIT](LICENSE)
