# `skim` — Architecture & Technical Specification

> **The 500-Token Browser for AI Agents** — a zero-bloat Chrome DevTools Protocol (CDP) CLI and local `stdio` MCP server that compiles live web pages into deterministic `<500`-token interactive maps.

## 1. Problem & Design Goals

Existing browser MCP servers serialize 15,000–35,000 tokens of raw HTML or verbose accessibility trees per page load and require downloading 300MB+ browser bundles. `skim` eliminates both:

1. **Zero 300MB Browser Downloads:** Auto-discovers locally installed Chrome, Edge, Brave, or Chromium across Windows, macOS, and Linux (`SKIM_CHROME_PATH` override supported), or attaches directly to an existing `--cdp-url http://127.0.0.1:9222`. Speaks raw CDP over Node 20+ native `WebSocket` and `fetch`.
2. **Hard Deterministic Token Budget (`<500` tokens default):** Every snapshot is compiled via `gpt-tokenizer` (cl100k/o200k BPE) to strictly fit within `--max-tokens` (default `500`), allocating ~60% budget to viewport-prioritized interactive elements and ~40% to distilled semantic text.
3. **Deterministic Numeric Refs (`[1]`, `[2]`, …):** Interactive nodes receive stable sequential indices stamped via `data-skim-ref`. Agents interact using simple integer refs (`click(1)`, `type(2, "hello")`) instead of brittle CSS selectors or XPaths.
4. **Protocol-Safe Local `stdio` MCP:** Implements newline-delimited JSON-RPC 2.0 supporting both **`2026-07-28`** (`server/discover`, explicit `page_id` handles) and backwards-compatible **`2025-11-25`** (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`). All diagnostics log strictly to `stderr`.
5. **Minimalist CLI Aesthetic:** Monochrome + muted blue/gold ANSI output honoring `NO_COLOR`.

## 2. CLI Surface (`commander`)

- `skim open <url> [--max-tokens 500] [--viewport 1280x800] [--cdp-url <url>] [--json]`
- `skim bench <urls...> [--max-tokens 500] [--markdown]`
- `skim serve [--headless] [--no-headless] [--cdp-url <url>] [--max-tokens 500]`
- `skim doctor [--cdp-url <url>]`

## 3. MCP Tool Contract (`skim serve`)

| Tool | Arguments | Return Payload |
| :--- | :--- | :--- |
| `skim_open` | `url: string`, `max_tokens?: number` | `{ page_id, url, title, tokens, raw_tokens, reduction_pct, map }` |
| `skim_click` | `page_id: string`, `ref: number` | `{ page_id, clicked_ref, url, title, tokens, map }` |
| `skim_type` | `page_id: string`, `ref: number`, `text: string`, `submit?: boolean` | `{ page_id, typed_ref, submitted, url, title, tokens, map }` |
| `skim_scroll` | `page_id: string`, `direction: "down" \| "up"` | `{ page_id, direction, scroll_y, tokens, map }` |
| `skim_screenshot` | `page_id: string`, `annotate?: boolean` | `{ page_id, mime_type: "image/jpeg", width, height, annotated, data_base64 }` + MCP image content block |
| `skim_close` | `page_id: string` | `{ page_id, closed: true }` |

## 4. Page Compiler Pipeline (`src/compiler.ts`)

1. **Visibility & Clutter Filtering:** Excludes `script`, `style`, `noscript`, `svg`, `template`, `iframe`, `aria-hidden="true"`, hidden/zero-area boxes, and cookie/consent banners (`cookie`, `consent`, `gdpr`, `onetrust`, `cookiebot`).
2. **Interactive Extraction & Ordering:** Extracts `a[href]`, `button`, `input`, `textarea`, `select`, `[role="button"|"link"|"tab"|"menuitem"|"checkbox"|"radio"|"switch"]`, `[tabindex]`, sorting viewport-visible elements first (`inViewport`), then reading order (`top`, `left`). Stamps `data-skim-ref="1..N"`.
3. **Content Extraction:** Extracts landmarks/headings (`h1`–`h4`) and meaningful body blocks (`p`, `li`, `td`, `th`, `blockquote`, `pre`, `article`, `main`) deduplicated against interactive labels.
4. **Hard Token Budget Enforcement:** Measures exact BPE token count via `gpt-tokenizer` for header (`URL`, `TITLE`), reserves ~60% of remaining tokens for `INTERACTIVE:` lines and ~40% for `CONTENT:` lines (rolling unused interactive budget into content and vice versa), truncating strictly at whole-line boundaries with `... (+N more items, call skim_scroll)`.

## 5. Module Layout

```text
src/
├── cli.ts              # CLI entrypoint (open, bench, serve, doctor)
├── index.ts            # Public TypeScript exports
├── browser/
│   ├── discover.ts     # Cross-platform Chrome/Edge/Brave/Chromium binary discovery
│   ├── launcher.ts     # Ephemeral-port headless browser manager + --cdp-url attach
│   └── cdp.ts          # Zero-dependency WebSocket CDP client (send/on/sessions)
├── compiler.ts         # Deterministic <500-token DOM/HTML compiler + in-page script
├── actions.ts          # Ref-based click, type, scroll, and annotated screenshot engine
├── tokenizer.ts        # Local BPE token counter (gpt-tokenizer)
├── bench.ts            # Raw DOM vs AX Tree vs skim benchmark runner & formatter
└── mcp.ts              # Lean stdio JSON-RPC 2.0 MCP server (2026-07-28 + 2025-11-25)
```
