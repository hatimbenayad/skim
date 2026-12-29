import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discoverBrowser, SkimBrowser } from "../src/index.js";

const hasLocalBrowser = (() => {
  try {
    return discoverBrowser() !== null;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasLocalBrowser)("live raw CDP smoke test (real local browser)", () => {
  let server: http.Server;
  let baseUrl = "";

  beforeAll(async () => {
    const fixtureHtml = `<!doctype html>
    <html>
      <head><title>Skim Live CDP Fixture</title></head>
      <body style="font-family:sans-serif;padding:32px;height:2000px;">
        <h1>Live CDP Interactive Test</h1>
        <p>Deterministic browser interaction without Playwright downloads.</p>
        <div id="cookie-banner" class="cookie-consent"><button>Accept Cookies</button></div>
        <label for="nameInput">Developer Name</label>
        <input id="nameInput" type="text" placeholder="Enter name" />
        <button id="submitBtn" onclick="document.getElementById('status').textContent = 'Hello, ' + document.getElementById('nameInput').value + '!'">Greet</button>
        <p id="status">Waiting for input</p>
      </body>
    </html>`;

    server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(fixtureHtml);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (addr && typeof addr !== "string") {
          baseUrl = `http://127.0.0.1:${addr.port}/`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("opens, compiles <500 tokens, types, clicks, scrolls, and captures annotated screenshot", async () => {
    const browser = new SkimBrowser({ headless: true, maxTokens: 500 });
    try {
      const { pageId, compiled } = await browser.open(baseUrl);
      expect(compiled.tokens).toBeLessThanOrEqual(500);
      expect(compiled.map).toContain("Live CDP Interactive Test");
      expect(compiled.map).toContain('[1] input[text] "Developer Name"');
      expect(compiled.map).toContain('[2] button "Greet"');
      expect(compiled.map).not.toContain("Accept Cookies");

      const afterType = await browser.type(pageId, 1, "Hatim", false);
      expect(afterType.map).toContain('val="Hatim"');

      const afterClick = await browser.click(pageId, 2);
      expect(afterClick.map).toContain("Hello, Hatim!");

      const afterScroll = await browser.scroll(pageId, "down");
      expect(afterScroll.scrollY).toBeGreaterThan(0);

      const shot = await browser.screenshot(pageId, true);
      expect(shot.mimeType).toBe("image/jpeg");
      expect(shot.dataBase64.length).toBeGreaterThan(500);

      await browser.closePage(pageId);
    } finally {
      await browser.closeAll();
    }
  });
});
