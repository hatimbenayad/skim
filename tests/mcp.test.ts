import { describe, expect, it, vi } from "vitest";
import {
  SKIM_MCP_TOOLS,
  SkimMcpServer,
  type CompiledPage,
  type ScreenshotResult,
  type SkimBackend,
} from "../src/index.js";

function makeFakeCompiled(url = "https://example.com/login"): CompiledPage {
  const map = [
    `URL: ${url}`,
    "TITLE: Sign in",
    "INTERACTIVE:",
    '[1] input[email] "Email" (required)',
    '[2] button "Continue"',
    "CONTENT:",
    "# Sign in",
  ].join("\n");
  return {
    url,
    title: "Sign in",
    map,
    tokens: 42,
    rawTokens: 1800,
    reductionPct: 97.7,
    interactiveShown: 2,
    interactiveTotal: 2,
    contentShown: 1,
    contentTotal: 1,
    truncated: false,
    scrollY: 0,
    maxScrollY: 800,
    refs: new Map(),
  };
}

function makeMockBackend(): SkimBackend {
  const shot: ScreenshotResult = {
    pageId: "p_test01",
    mimeType: "image/jpeg",
    width: 1280,
    height: 800,
    annotated: true,
    dataBase64: "AAAA",
  };
  return {
    open: vi.fn(async (url: string) => ({ pageId: "p_test01", compiled: makeFakeCompiled(url) })),
    click: vi.fn(async () => makeFakeCompiled("https://example.com/dashboard")),
    type: vi.fn(async () => makeFakeCompiled("https://example.com/login")),
    scroll: vi.fn(async () => ({ ...makeFakeCompiled(), scrollY: 680 })),
    screenshot: vi.fn(async (_pageId: string, annotate = true) => ({ ...shot, annotated: annotate })),
    closePage: vi.fn(async () => {}),
    closeAll: vi.fn(async () => {}),
  };
}

describe("SkimMcpServer JSON-RPC 2.0 protocol", () => {
  it("supports 2026-07-28 stateless server/discover", async () => {
    const server = new SkimMcpServer(makeMockBackend());
    const resp = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "server/discover" });
    expect(resp?.error).toBeUndefined();
    const res = resp?.result as { protocolVersion: string; tools: unknown[]; serverInfo: { name: string } };
    expect(res.protocolVersion).toBe("2026-07-28");
    expect(res.serverInfo.name).toBe("skim");
    expect(res.tools).toHaveLength(6);
  });

  it("negotiates both 2026-07-28 and backwards-compatible 2025-11-25 initialize handshakes", async () => {
    const server = new SkimMcpServer(makeMockBackend());
    const r2025 = await server.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2025-11-25" },
    });
    expect((r2025?.result as { protocolVersion: string }).protocolVersion).toBe("2025-11-25");

    const r2026 = await server.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: { protocolVersion: "2026-07-28" },
    });
    expect((r2026?.result as { protocolVersion: string }).protocolVersion).toBe("2026-07-28");

    const notif = await server.handleRequest({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(notif).toBeNull();
  });

  it("exposes all 6 lean tools via tools/list", async () => {
    const server = new SkimMcpServer(makeMockBackend());
    const resp = await server.handleRequest({ jsonrpc: "2.0", id: 4, method: "tools/list" });
    const tools = (resp?.result as { tools: typeof SKIM_MCP_TOOLS }).tools;
    expect(tools.map((t) => t.name)).toEqual([
      "skim_open",
      "skim_click",
      "skim_type",
      "skim_scroll",
      "skim_screenshot",
      "skim_close",
    ]);
  });

  it("executes full tool call lifecycle and validates bad params", async () => {
    const backend = makeMockBackend();
    const server = new SkimMcpServer(backend);

    const badUrl = await server.handleRequest({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "skim_open", arguments: { url: "ftp://invalid" } },
    });
    expect(badUrl?.error?.code).toBe(-32602);

    const openResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "skim_open", arguments: { url: "https://example.com/login", max_tokens: 400 } },
    });
    expect(openResp?.error).toBeUndefined();
    const opened = (openResp?.result as { structuredContent: { page_id: string; tokens: number } }).structuredContent;
    expect(opened.page_id).toBe("p_test01");
    expect(opened.tokens).toBe(42);

    const typeResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "skim_type", arguments: { page_id: "p_test01", ref: 1, text: "dev@example.com", submit: true } },
    });
    expect(typeResp?.error).toBeUndefined();
    expect(backend.type).toHaveBeenCalledWith("p_test01", 1, "dev@example.com", true);

    const clickResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "skim_click", arguments: { page_id: "p_test01", ref: 2 } },
    });
    expect(clickResp?.error).toBeUndefined();
    expect(backend.click).toHaveBeenCalledWith("p_test01", 2);

    const scrollResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 14,
      method: "tools/call",
      params: { name: "skim_scroll", arguments: { page_id: "p_test01", direction: "down" } },
    });
    expect(scrollResp?.error).toBeUndefined();

    const shotResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 15,
      method: "tools/call",
      params: { name: "skim_screenshot", arguments: { page_id: "p_test01", annotate: true } },
    });
    const content = (shotResp?.result as { content: Array<{ type: string; mimeType?: string }> }).content;
    expect(content[0]?.type).toBe("image");
    expect(content[0]?.mimeType).toBe("image/jpeg");

    const closeResp = await server.handleRequest({
      jsonrpc: "2.0",
      id: 16,
      method: "tools/call",
      params: { name: "skim_close", arguments: { page_id: "p_test01" } },
    });
    expect(closeResp?.error).toBeUndefined();
    expect(backend.closePage).toHaveBeenCalledWith("p_test01");
  });
});
