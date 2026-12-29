import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";

/**
 * Minimal, zero-dependency Chrome DevTools Protocol (CDP) WebSocket client.
 * Uses Node 22+ native global WebSocket when available, with a built-in zero-dep
 * RFC 6455 client over `node:http` for Node 20 compatibility (zero Playwright/ws deps).
 */

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export type CdpEventHandler = (params: Record<string, unknown>, sessionId?: string) => void;

interface Transport {
  sendText(data: string): void;
  close(): void;
  onMessage(cb: (data: string) => void): void;
  onClose(cb: () => void): void;
}

function connectNativeWebSocket(wsUrl: string, timeoutMs: number): Promise<Transport> {
  return new Promise((resolve, reject) => {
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
      resolve({
        sendText: (data) => ws.send(data),
        close: () => {
          try {
            ws.close();
          } catch {
            // ignore
          }
        },
        onMessage: (cb) => {
          ws.addEventListener("message", (ev) => cb(String(ev.data)));
        },
        onClose: (cb) => {
          ws.addEventListener("close", () => cb());
        },
      });
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error(`Failed to connect to CDP WebSocket: ${wsUrl}`));
    });
  });
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const masked = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
  }
  return Buffer.concat([header, mask, masked]);
}

function connectRawHttpWebSocket(wsUrl: string, timeoutMs: number): Promise<Transport> {
  const parsed = new URL(wsUrl);
  const key = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: parsed.hostname,
      port: Number(parsed.port) || 80,
      path: `${parsed.pathname}${parsed.search}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });

    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`Timed out connecting to CDP WebSocket: ${wsUrl}`));
    }, timeoutMs);

    req.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    req.on("upgrade", (res, socket: Duplex, head: Buffer) => {
      clearTimeout(timer);
      if (res.headers["sec-websocket-accept"] !== expectedAccept) {
        socket.destroy();
        reject(new Error("Invalid WebSocket handshake accept header"));
        return;
      }

      let msgHandler: ((data: string) => void) | null = null;
      let closeHandler: (() => void) | null = null;
      let buf: Buffer = Buffer.alloc(0);
      let fragChunks: Buffer[] = [];

      const drainFrames = () => {
        while (buf.length >= 2) {
          const b0 = buf[0] ?? 0;
          const b1 = buf[1] ?? 0;
          const fin = (b0 & 0x80) !== 0;
          const opcode = b0 & 0x0f;
          const isMasked = (b1 & 0x80) !== 0;
          let payloadLen = b1 & 0x7f;
          let offset = 2;

          if (payloadLen === 126) {
            if (buf.length < 4) return;
            payloadLen = buf.readUInt16BE(2);
            offset = 4;
          } else if (payloadLen === 127) {
            if (buf.length < 10) return;
            payloadLen = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }

          const maskLen = isMasked ? 4 : 0;
          const frameEnd = offset + maskLen + payloadLen;
          if (buf.length < frameEnd) return;

          const payload = Buffer.from(buf.subarray(offset + maskLen, frameEnd));
          if (isMasked) {
            const maskKey = buf.subarray(offset, offset + 4);
            for (let i = 0; i < payload.length; i++) {
              payload[i] = (payload[i] ?? 0) ^ (maskKey[i & 3] ?? 0);
            }
          }
          buf = buf.subarray(frameEnd);

          if (opcode === 0x8) {
            socket.end();
            return;
          }
          if (opcode === 0x9) {
            socket.write(encodeClientFrame(0xA, payload));
            continue;
          }
          if (opcode === 0xA) {
            continue;
          }
          if (opcode === 0x1 || opcode === 0x0) {
            fragChunks.push(payload);
            if (fin) {
              const full = Buffer.concat(fragChunks).toString("utf8");
              fragChunks = [];
              msgHandler?.(full);
            }
          }
        }
      };

      const onData = (chunk: Buffer) => {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        drainFrames();
      };

      socket.on("data", onData);
      socket.on("close", () => closeHandler?.());
      socket.on("error", () => closeHandler?.());

      resolve({
        sendText: (data) => {
          socket.write(encodeClientFrame(0x1, Buffer.from(data, "utf8")));
        },
        close: () => {
          try {
            socket.write(encodeClientFrame(0x8, Buffer.alloc(0)));
            socket.end();
          } catch {
            // ignore
          }
        },
        onMessage: (cb) => {
          msgHandler = cb;
          if (head.length > 0) {
            onData(head);
          }
        },
        onClose: (cb) => {
          closeHandler = cb;
        },
      });
    });

    req.end();
  });
}

export class CdpClient {
  private transport: Transport;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private listeners = new Map<string, Set<CdpEventHandler>>();
  private closed = false;

  private constructor(transport: Transport) {
    this.transport = transport;
    this.transport.onMessage((raw) => {
      this.handleMessage(raw);
    });
    this.transport.onClose(() => {
      this.closed = true;
      for (const [, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(new Error("CDP WebSocket connection closed"));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpClient> {
    const transport =
      typeof globalThis.WebSocket === "function"
        ? await connectNativeWebSocket(wsUrl, timeoutMs)
        : await connectRawHttpWebSocket(wsUrl, timeoutMs);
    return new CdpClient(transport);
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
        this.transport.sendText(JSON.stringify(payload));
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
    this.transport.close();
  }
}
