import readline from "node:readline";
import { SkimBrowser, type ScreenshotResult } from "./actions.js";
import type { CompiledPage } from "./compiler.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface SkimBackend {
  open(url: string, options?: { maxTokens?: number }): Promise<{ pageId: string; compiled: CompiledPage }>;
  click(pageId: string, ref: number): Promise<CompiledPage>;
  type(pageId: string, ref: number, text: string, submit?: boolean): Promise<CompiledPage>;
  scroll(pageId: string, direction: "down" | "up"): Promise<CompiledPage>;
  screenshot(pageId: string, annotate?: boolean): Promise<ScreenshotResult>;
  closePage(pageId: string): Promise<void>;
  closeAll(): Promise<void>;
}

export const SUPPORTED_PROTOCOL_VERSIONS = ["2026-07-28", "2025-11-25"] as const;

export const SKIM_MCP_TOOLS = [
  {
    name: "skim_open",
    description:
      "Open a URL in local Chrome/Edge/Chromium over raw CDP and return a deterministic <500-token interactive page map with [1]..[N] refs.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL to navigate to." },
        max_tokens: {
          type: "integer",
          minimum: 64,
          maximum: 4000,
          description: "Hard token budget for compiled map (default: 500).",
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
  {
    name: "skim_click",
    description: "Click an interactive element by its numeric [ref] handle and return the updated compact page map.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "string", description: "Page handle returned by skim_open." },
        ref: { type: "integer", minimum: 1, description: "Numeric element ref (e.g. 1, 2, 3)." },
      },
      required: ["page_id", "ref"],
      additionalProperties: false,
    },
  },
  {
    name: "skim_type",
    description: "Focus an input/textarea by its numeric [ref], type text, optionally press Enter, and return the updated map.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "string", description: "Page handle returned by skim_open." },
        ref: { type: "integer", minimum: 1, description: "Numeric input element ref." },
        text: { type: "string", description: "Text to enter into the element." },
        submit: { type: "boolean", description: "Press Enter after typing (default: false)." },
      },
      required: ["page_id", "ref", "text"],
      additionalProperties: false,
    },
  },
  {
    name: "skim_scroll",
    description: "Scroll the viewport down or up by one screen and return the updated compact page map.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "string", description: "Page handle returned by skim_open." },
        direction: { type: "string", enum: ["down", "up"], description: "Scroll direction." },
      },
      required: ["page_id", "direction"],
      additionalProperties: false,
    },
  },
  {
    name: "skim_screenshot",
    description:
      "Capture a compressed JPEG viewport screenshot with optional [1], [2] numeric bounding-box overlays on interactive elements.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "string", description: "Page handle returned by skim_open." },
        annotate: { type: "boolean", description: "Overlay numbered ref boxes (default: true)." },
      },
      required: ["page_id"],
      additionalProperties: false,
    },
  },
  {
    name: "skim_close",
    description: "Close an open page tab cleanly and release its resources.",
    inputSchema: {
      type: "object",
      properties: {
        page_id: { type: "string", description: "Page handle returned by skim_open." },
      },
      required: ["page_id"],
      additionalProperties: false,
    },
  },
] as const;

export class SkimMcpServer {
  private backend: SkimBackend;
  private serverVersion: string;

  constructor(backend: SkimBackend, serverVersion = "0.1.0") {
    this.backend = backend;
    this.serverVersion = serverVersion;
  }

  private serverInfo() {
    return {
      name: "skim",
      version: this.serverVersion,
    };
  }

  private capabilities() {
    return {
      tools: { listChanged: false },
    };
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id ?? null;

    if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
      return null;
    }

    if (req.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    // MCP 2026-07-28 stateless discovery
    if (req.method === "server/discover") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2026-07-28",
          supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
          serverInfo: this.serverInfo(),
          capabilities: this.capabilities(),
          tools: SKIM_MCP_TOOLS,
        },
      };
    }

    // MCP 2025-11-25 & 2026-07-28 initialize handshake
    if (req.method === "initialize") {
      const requested =
        typeof req.params?.["protocolVersion"] === "string"
          ? req.params["protocolVersion"]
          : "2025-11-25";
      const negotiated = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : "2025-11-25";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: negotiated,
          serverInfo: this.serverInfo(),
          capabilities: this.capabilities(),
        },
      };
    }

    if (req.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: SKIM_MCP_TOOLS },
      };
    }

    if (req.method === "tools/call") {
      const name = req.params?.["name"];
      const args = (req.params?.["arguments"] ?? {}) as Record<string, unknown>;
      if (typeof name !== "string") {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: missing tool name" },
        };
      }
      return this.dispatchTool(id, name, args);
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  private async dispatchTool(
    id: string | number | null,
    name: string,
    args: Record<string, unknown>,
  ): Promise<JsonRpcResponse> {
    try {
      switch (name) {
        case "skim_open": {
          const url = args["url"];
          if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "skim_open requires an http(s) 'url' string." },
            };
          }
          const maxTokens =
            typeof args["max_tokens"] === "number" ? args["max_tokens"] : undefined;
          const { pageId, compiled } = await this.backend.open(url, { maxTokens });
          const payload = {
            page_id: pageId,
            url: compiled.url,
            title: compiled.title,
            tokens: compiled.tokens,
            raw_tokens: compiled.rawTokens,
            reduction_pct: compiled.reductionPct,
            map: compiled.map,
          };
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            },
          };
        }

        case "skim_click": {
          const pageId = args["page_id"];
          const ref = args["ref"];
          if (typeof pageId !== "string" || typeof ref !== "number" || !Number.isInteger(ref) || ref < 1) {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "skim_click requires string 'page_id' and positive integer 'ref'." },
            };
          }
          const compiled = await this.backend.click(pageId, ref);
          const payload = {
            page_id: pageId,
            clicked_ref: ref,
            url: compiled.url,
            title: compiled.title,
            tokens: compiled.tokens,
            map: compiled.map,
          };
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            },
          };
        }

        case "skim_type": {
          const pageId = args["page_id"];
          const ref = args["ref"];
          const text = args["text"];
          const submit = Boolean(args["submit"]);
          if (
            typeof pageId !== "string" ||
            typeof ref !== "number" ||
            !Number.isInteger(ref) ||
            ref < 1 ||
            typeof text !== "string"
          ) {
            return {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32602,
                message: "skim_type requires string 'page_id', positive integer 'ref', and string 'text'.",
              },
            };
          }
          const compiled = await this.backend.type(pageId, ref, text, submit);
          const payload = {
            page_id: pageId,
            typed_ref: ref,
            submitted: submit,
            url: compiled.url,
            title: compiled.title,
            tokens: compiled.tokens,
            map: compiled.map,
          };
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            },
          };
        }

        case "skim_scroll": {
          const pageId = args["page_id"];
          const direction = args["direction"];
          if (typeof pageId !== "string" || (direction !== "down" && direction !== "up")) {
            return {
              jsonrpc: "2.0",
              id,
              error: {
                code: -32602,
                message: "skim_scroll requires string 'page_id' and direction 'down' | 'up'.",
              },
            };
          }
          const compiled = await this.backend.scroll(pageId, direction);
          const payload = {
            page_id: pageId,
            direction,
            scroll_y: compiled.scrollY,
            tokens: compiled.tokens,
            map: compiled.map,
          };
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
              structuredContent: payload,
            },
          };
        }

        case "skim_screenshot": {
          const pageId = args["page_id"];
          const annotate = args["annotate"] === undefined ? true : Boolean(args["annotate"]);
          if (typeof pageId !== "string") {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "skim_screenshot requires string 'page_id'." },
            };
          }
          const shot = await this.backend.screenshot(pageId, annotate);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [
                {
                  type: "image",
                  data: shot.dataBase64,
                  mimeType: shot.mimeType,
                },
                {
                  type: "text",
                  text: JSON.stringify({
                    page_id: shot.pageId,
                    width: shot.width,
                    height: shot.height,
                    annotated: shot.annotated,
                    mime_type: shot.mimeType,
                  }),
                },
              ],
            },
          };
        }

        case "skim_close": {
          const pageId = args["page_id"];
          if (typeof pageId !== "string") {
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32602, message: "skim_close requires string 'page_id'." },
            };
          }
          await this.backend.closePage(pageId);
          const payload = { page_id: pageId, closed: true };
          return {
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: JSON.stringify(payload) }],
              structuredContent: payload,
            },
          };
        }

        default:
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: `Unknown tool: ${name}` },
          };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: message }],
        },
      };
    }
  }
}

export async function runStdioMcpServer(options: {
  headless?: boolean;
  cdpUrl?: string;
  maxTokens?: number;
}): Promise<void> {
  const browser = new SkimBrowser({
    headless: options.headless ?? true,
    cdpUrl: options.cdpUrl,
    maxTokens: options.maxTokens ?? 500,
  });
  const server = new SkimMcpServer(browser);

  process.stderr.write(`[skim] MCP stdio server ready (max_tokens=${options.maxTokens ?? 500})\n`);

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  const cleanup = async () => {
    await browser.closeAll();
  };

  process.on("SIGINT", () => {
    void cleanup().finally(() => process.exit(0));
  });
  process.on("SIGTERM", () => {
    void cleanup().finally(() => process.exit(0));
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errResp: JsonRpcResponse = {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: invalid JSON" },
      };
      process.stdout.write(`${JSON.stringify(errResp)}\n`);
      continue;
    }
    const resp = await server.handleRequest(parsed);
    if (resp) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  }

  await cleanup();
}
