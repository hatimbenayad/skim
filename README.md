# skim

**The 500-Token Browser for AI Agents** — a fast, zero-bloat Chrome DevTools Protocol (CDP) CLI and local `stdio` MCP server that cuts webpage token overhead by 95%+.

Standard browser MCP servers dump 15,000–30,000 tokens of raw DOM or verbose accessibility trees on every page load. `skim` connects directly to your installed Chrome, Edge, Brave, or Chromium over raw CDP (zero 300MB browser downloads) and deterministically compiles any live webpage into a **<500-token interactive map**: numbered clickable elements (`[1]`, `[2]`), form inputs, and distilled semantic text—with on-demand annotated screenshots only when needed.

## License

MIT
