/**
 * Minimal, zero-dependency Chrome DevTools Protocol (CDP) WebSocket client.
 * Uses Node 20+ native global WebSocket — zero Playwright or Puppeteer dependency.
 */

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type CdpEventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

export class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private listeners = new Map<string, Set<CdpEventHandler>>();
  private closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener("message", (event) => {
      this.handleMessage(String(event.data));
    });
    this.ws.addEventListener("close", () => {
      this.closed = true;
      for (const [, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(new Error("CDP WebSocket connection closed"));
      }
      this.pending.clear();
    });
    this.ws.addEventListener("error", () => {
      // Handled via close / pending rejections
    });
  }

  static async connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpClient> {
    return new Promise<CdpClient>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpClient(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error(`Failed to connect to CDP WebSocket: ${wsUrl}`));
      });
    });
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg["id"] === "number") {
      const req = this.pending.get(msg["id"]);
      if (!req) return;
      this.pending.delete(msg["id"]);
      clearTimeout(req.timer);
      const errObj = msg["error"] as { code?: number; message?: string } | undefined;
      if (errObj) {
        req.reject(new Error(`CDP error (${errObj.code ?? -1}): ${errObj.message ?? "Unknown error"}`));
      } else {
        req.resolve((msg["result"] as Record<string, unknown>) ?? {});
      }
      return;
    }

    if (typeof msg["method"] === "string") {
      const handlers = this.listeners.get(msg["method"]);
      if (!handlers) return;
      const params = (msg["params"] as Record<string, unknown>) ?? {};
      const sessionId = typeof msg["sessionId"] === "string" ? msg["sessionId"] : undefined;
      for (const fn of handlers) {
        try {
          fn(params, sessionId);
        } catch {
          // isolate listener errors
        }
      }
    }
  }

  async send<T extends Record<string, unknown> = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    timeoutMs = 20_000,
  ): Promise<T> {
    if (this.closed) {
      throw new Error(`Cannot send CDP command "${method}": connection is closed`);
    }
    const id = this.nextId++;
    const payload: Record<string, unknown> = { id, method, params };
    if (sessionId) {
      payload["sessionId"] = sessionId;
    }

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP command "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });

      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  on(method: string, handler: CdpEventHandler): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  waitForEvent(
    method: string,
    sessionId?: string,
    timeoutMs = 15_000,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event "${method}"`));
      }, timeoutMs);

      const off = this.on(method, (params, evSession) => {
        if (sessionId && evSession !== sessionId) return;
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}
