import { randomUUID } from "node:crypto";
import type { CdpClient } from "./browser/cdp.js";
import { launchOrAttachBrowser, type BrowserHandle, type LaunchOptions } from "./browser/launcher.js";
import {
  compileSnapshot,
  PAGE_EXTRACTION_SCRIPT,
  type CompiledPage,
  type RawPageSnapshot,
} from "./compiler.js";

export interface Viewport {
  width: number;
  height: number;
}

export interface ManagedPage {
  pageId: string;
  targetId: string;
  sessionId: string;
  viewport: Viewport;
  defaultMaxTokens: number;
}

export interface ScreenshotResult {
  pageId: string;
  mimeType: "image/jpeg";
  width: number;
  height: number;
  annotated: boolean;
  dataBase64: string;
}

export function parseViewport(spec = "1280x800"): Viewport {
  const m = spec.trim().match(/^(\d{3,4})x(\d{3,4})$/i);
  if (!m) {
    throw new Error(`Invalid viewport "${spec}". Expected WIDTHxHEIGHT (e.g. 1280x800).`);
  }
  return { width: Number(m[1]), height: Number(m[2]) };
}

async function evalJson<T>(cdp: CdpClient, sessionId: string, expression: string): Promise<T> {
  const res = await cdp.send<{
    result?: { value?: T; description?: string };
    exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(
    "Runtime.evaluate",
    {
      expression,
      returnByValue: true,
      awaitPromise: true,
    },
    sessionId,
  );

  if (res.exceptionDetails) {
    const detail =
      res.exceptionDetails.exception?.description ??
      res.exceptionDetails.text ??
      "JavaScript evaluation error";
    throw new Error(`Page evaluation failed: ${detail}`);
  }

  return res.result?.value as T;
}

async function waitForSettle(cdp: CdpClient, sessionId: string, settleMs = 350): Promise<void> {
  try {
    await evalJson<boolean>(
      cdp,
      sessionId,
      `new Promise((resolve) => {
        if (document.readyState === 'complete') {
          setTimeout(() => resolve(true), ${settleMs});
        } else {
          const done = () => setTimeout(() => resolve(true), ${settleMs});
          window.addEventListener('load', done, { once: true });
          setTimeout(() => resolve(true), ${Math.max(1500, settleMs * 4)});
        }
      })`,
    );
  } catch {
    await new Promise((r) => setTimeout(r, settleMs));
  }
}

export class SkimBrowser {
  private handle: BrowserHandle | null = null;
  private pages = new Map<string, ManagedPage>();
  private launchOpts: LaunchOptions;
  private defaultMaxTokens: number;
  private defaultViewport: Viewport;

  constructor(options: LaunchOptions & { maxTokens?: number; viewport?: Viewport } = {}) {
    this.launchOpts = options;
    this.defaultMaxTokens = options.maxTokens ?? 500;
    this.defaultViewport = options.viewport ?? { width: 1280, height: 800 };
  }

  async ensureConnected(): Promise<BrowserHandle> {
    if (!this.handle) {
      this.handle = await launchOrAttachBrowser(this.launchOpts);
    }
    return this.handle;
  }

  private getPage(pageId: string): { handle: BrowserHandle; page: ManagedPage } {
    if (!this.handle) {
      throw new Error("Browser is not connected. Call skim_open first.");
    }
    const page = this.pages.get(pageId);
    if (!page) {
      throw new Error(`Unknown page_id "${pageId}". Call skim_open to create a page first.`);
    }
    return { handle: this.handle, page };
  }

  async snapshotPage(pageId: string, maxTokens?: number): Promise<CompiledPage> {
    const { handle, page } = this.getPage(pageId);
    const snap = await evalJson<RawPageSnapshot>(
      handle.cdp,
      page.sessionId,
      PAGE_EXTRACTION_SCRIPT,
    );
    return compileSnapshot(snap, maxTokens ?? page.defaultMaxTokens);
  }

  async open(
    url: string,
    options: { maxTokens?: number; viewport?: Viewport } = {},
  ): Promise<{ pageId: string; compiled: CompiledPage }> {
    const handle = await this.ensureConnected();
    const viewport = options.viewport ?? this.defaultViewport;
    const maxTokens = options.maxTokens ?? this.defaultMaxTokens;

    const created = await handle.cdp.send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
    });
    const attached = await handle.cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: created.targetId,
      flatten: true,
    });

    const sessionId = attached.sessionId;
    await handle.cdp.send("Page.enable", {}, sessionId);
    await handle.cdp.send("Runtime.enable", {}, sessionId);
    await handle.cdp.send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: viewport.width,
        height: viewport.height,
        deviceScaleFactor: 1,
        mobile: false,
      },
      sessionId,
    );

    const pageId = `p_${randomUUID().slice(0, 8)}`;
    this.pages.set(pageId, {
      pageId,
      targetId: created.targetId,
      sessionId,
      viewport,
      defaultMaxTokens: maxTokens,
    });

    const loadPromise = handle.cdp
      .waitForEvent("Page.loadEventFired", sessionId, 15_000)
      .catch(() => ({}));

    const nav = await handle.cdp.send<{ errorText?: string }>(
      "Page.navigate",
      { url },
      sessionId,
    );
    if (nav.errorText) {
      await this.closePage(pageId).catch(() => {});
      throw new Error(`Navigation to ${url} failed: ${nav.errorText}`);
    }

    await loadPromise;
    await waitForSettle(handle.cdp, sessionId, 350);

    const compiled = await this.snapshotPage(pageId, maxTokens);
    return { pageId, compiled };
  }

  async click(pageId: string, ref: number, maxTokens?: number): Promise<CompiledPage> {
    const { handle, page } = this.getPage(pageId);
    const coords = await evalJson<{ found: boolean; x: number; y: number }>(
      handle.cdp,
      page.sessionId,
      `(() => {
        const el = document.querySelector('[data-skim-ref="${Math.floor(ref)}"]');
        if (!el) return { found: false, x: 0, y: 0 };
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        return { found: true, x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
    );

    if (!coords.found) {
      throw new Error(`Interactive ref [${ref}] not found on page ${pageId}.`);
    }

    await handle.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: coords.x, y: coords.y },
      page.sessionId,
    );
    await handle.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mousePressed", x: coords.x, y: coords.y, button: "left", clickCount: 1 },
      page.sessionId,
    );
    await handle.cdp.send(
      "Input.dispatchMouseEvent",
      { type: "mouseReleased", x: coords.x, y: coords.y, button: "left", clickCount: 1 },
      page.sessionId,
    );

    await waitForSettle(handle.cdp, page.sessionId, 350);
    return this.snapshotPage(pageId, maxTokens);
  }

  async type(
    pageId: string,
    ref: number,
    text: string,
    submit = false,
    maxTokens?: number,
  ): Promise<CompiledPage> {
    const { handle, page } = this.getPage(pageId);
    const ok = await evalJson<boolean>(
      handle.cdp,
      page.sessionId,
      `(() => {
        const el = document.querySelector('[data-skim-ref="${Math.floor(ref)}"]');
        if (!el) return false;
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        el.focus();
        if ('value' in el && typeof el.value === 'string') {
          el.value = '';
        }
        return true;
      })()`,
    );

    if (!ok) {
      throw new Error(`Input ref [${ref}] not found on page ${pageId}.`);
    }

    await handle.cdp.send("Input.insertText", { text }, page.sessionId);
    await evalJson<void>(
      handle.cdp,
      page.sessionId,
      `(() => {
        const el = document.querySelector('[data-skim-ref="${Math.floor(ref)}"]');
        if (!el) return;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      })()`,
    );

    if (submit) {
      await handle.cdp.send(
        "Input.dispatchKeyEvent",
        { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
        page.sessionId,
      );
      await handle.cdp.send(
        "Input.dispatchKeyEvent",
        { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
        page.sessionId,
      );
    }

    await waitForSettle(handle.cdp, page.sessionId, 300);
    return this.snapshotPage(pageId, maxTokens);
  }

  async scroll(
    pageId: string,
    direction: "down" | "up",
    maxTokens?: number,
  ): Promise<CompiledPage> {
    const { handle, page } = this.getPage(pageId);
    const delta = direction === "down" ? Math.round(page.viewport.height * 0.85) : -Math.round(page.viewport.height * 0.85);
    await evalJson<void>(
      handle.cdp,
      page.sessionId,
      `window.scrollBy({ top: ${delta}, behavior: 'instant' })`,
    );
    await waitForSettle(handle.cdp, page.sessionId, 200);
    return this.snapshotPage(pageId, maxTokens);
  }

  async screenshot(pageId: string, annotate = true): Promise<ScreenshotResult> {
    const { handle, page } = this.getPage(pageId);

    if (annotate) {
      await evalJson<void>(
        handle.cdp,
        page.sessionId,
        `(() => {
          const old = document.getElementById('__skim_overlay__');
          if (old) old.remove();
          const root = document.createElement('div');
          root.id = '__skim_overlay__';
          root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
          document.querySelectorAll('[data-skim-ref]').forEach((el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0 || r.bottom < 0 || r.top > window.innerHeight) return;
            const box = document.createElement('div');
            box.style.cssText = 'position:fixed;border:1.5px solid #3b82f6;background:rgba(59,130,246,0.08);box-sizing:border-box;' +
              'left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px;';
            const tag = document.createElement('span');
            tag.textContent = '[' + el.getAttribute('data-skim-ref') + ']';
            tag.style.cssText = 'position:absolute;top:-16px;left:0;background:#111827;color:#f59e0b;font:700 11px monospace;padding:1px 4px;border-radius:2px;';
            box.appendChild(tag);
            root.appendChild(box);
          });
          document.documentElement.appendChild(root);
        })()`,
      );
    }

    try {
      const shot = await handle.cdp.send<{ data: string }>(
        "Page.captureScreenshot",
        { format: "jpeg", quality: 75 },
        page.sessionId,
      );
      return {
        pageId,
        mimeType: "image/jpeg",
        width: page.viewport.width,
        height: page.viewport.height,
        annotated: annotate,
        dataBase64: shot.data,
      };
    } finally {
      if (annotate) {
        await evalJson<void>(
          handle.cdp,
          page.sessionId,
          `document.getElementById('__skim_overlay__')?.remove()`,
        ).catch(() => {});
      }
    }
  }

  async getFullAxTreeTokens(pageId: string): Promise<number> {
    const { handle, page } = this.getPage(pageId);
    try {
      await handle.cdp.send("Accessibility.enable", {}, page.sessionId);
      const ax = await handle.cdp.send<Record<string, unknown>>(
        "Accessibility.getFullAXTree",
        {},
        page.sessionId,
      );
      const { countTokens } = await import("./tokenizer.js");
      return countTokens(JSON.stringify(ax));
    } catch {
      return 0;
    }
  }

  async closePage(pageId: string): Promise<void> {
    const entry = this.pages.get(pageId);
    if (!entry) return;
    this.pages.delete(pageId);
    if (this.handle) {
      await this.handle.cdp
        .send("Target.closeTarget", { targetId: entry.targetId })
        .catch(() => {});
    }
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.pages.keys()]) {
      await this.closePage(id);
    }
    if (this.handle) {
      await this.handle.close();
      this.handle = null;
    }
  }
}
