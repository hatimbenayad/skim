import { describe, expect, it } from "vitest";
import { compileHtml, countTokens } from "../src/index.js";

function buildBloatedEcommerceHtml(): string {
  const inlineCss = ".card{display:flex;padding:16px;border:1px solid #222;margin:8px;}\n".repeat(120);
  const inlineJs = "window.__TRACK__ = function(evt, payload) { console.log(evt, payload); };\n".repeat(120);
  const svgIcon = `<svg viewBox="0 0 24 24" width="24" height="24">${"<path d='M1 2 L3 4 L5 6 L7 8 L9 10 Z'/>".repeat(15)}</svg>`;
  const products = Array.from({ length: 65 }, (_, i) => {
    const n = i + 1;
    return `
      <article class="product-card" data-sku="SKU-${n}">
        ${svgIcon}
        <h3>Mechanical Keyboard Pro Model ${n} — Hot-Swap RGB Aluminum Edition</h3>
        <p>Tactile switches, PBT keycaps, USB-C coiled cable, and QMK/VIA firmware support for developers. Price: $${129 + n}.00</p>
        <a href="/products/keyboard-${n}?utm_source=catalog&ref=grid">View Details ${n}</a>
        <button type="button">Add to Cart #${n}</button>
      </article>
    `;
  }).join("\n");

  return `<!doctype html>
  <html lang="en">
    <head>
      <title>Acme Dev Gear — Storefront Catalog</title>
      <style>${inlineCss}</style>
      <script>${inlineJs}</script>
    </head>
    <body>
      <div id="onetrust-cookie-banner" class="cookie-consent-modal">
        <p>We value your privacy and use cookies to enhance your browsing experience.</p>
        <button>Accept All Cookies</button>
        <button>Manage Preferences</button>
      </div>
      <nav>
        <a href="/">Home</a>
        <a href="/cart">Cart (0)</a>
      </nav>
      <main>
        <h1>Developer Hardware Catalog</h1>
        <p>Free worldwide shipping on orders over $150. 2-year hardware warranty.</p>
        <input type="search" name="q" placeholder="Search keyboards, desks, monitors" />
        <button type="submit">Search</button>
        ${products}
      </main>
      <div hidden><button>Secret Hidden Button</button></div>
    </body>
  </html>`;
}

function buildBloatedSaasDashboardHtml(): string {
  const telemetryScript = `const metrics = ${JSON.stringify(
    Array.from({ length: 220 }, (_, i) => ({
      ts: 1735400000 + i * 60,
      cpu: 24.5,
      mem: 61.2,
      p99: 42 + (i % 17),
      region: "eu-west-1",
    })),
  )};`;

  const rows = Array.from({ length: 80 }, (_, i) => `
    <li class="event-row">
      Deployment #${1000 + i} to production-eu-west succeeded in ${12 + (i % 9)}s — commit a1b2c3${i}
      <a href="/deployments/${1000 + i}">Inspect</a>
      <button>Rollback #${1000 + i}</button>
    </li>
  `).join("\n");

  return `<!doctype html>
  <html>
    <head>
      <title>PulseCloud — Production Deployments</title>
      <script>${telemetryScript}</script>
    </head>
    <body>
      <aside class="gdpr-consent">
        <p>Cookie preferences required</p>
        <button>Accept Cookies</button>
      </aside>
      <main>
        <h1>Production Deployments</h1>
        <h2>Cluster Health: 99.98% Uptime</h2>
        <button>Trigger Deploy</button>
        <button>Pause Rollouts</button>
        <input type="text" aria-label="Filter deployments" placeholder="Filter by branch or SHA" />
        <ul>${rows}</ul>
      </main>
    </body>
  </html>`;
}

function buildLoginFormHtml(): string {
  const bloat = "/* boilerplate css */\n.login-bg{background:#09090b;color:#fafafa;}\n".repeat(160);
  return `<!doctype html>
  <html>
    <head>
      <title>Sign in — Workspace</title>
      <style>${bloat}</style>
    </head>
    <body>
      <main>
        <h1>Sign in to your workspace</h1>
        <p>Enter your credentials to continue.</p>
        <form action="/login" method="post">
          <label for="email">Email address</label>
          <input id="email" type="email" name="email" required />
          <label for="pw">Password</label>
          <input id="pw" type="password" name="password" required />
          <label for="rem">Remember this device</label>
          <input id="rem" type="checkbox" name="remember" checked />
          <button type="submit">Sign in</button>
          <a href="/reset">Forgot password?</a>
        </form>
      </main>
    </body>
  </html>`;
}

describe("skim 500-token page compiler", () => {
  it("compiles a bloated e-commerce catalog under 500 tokens with >90% reduction", () => {
    const html = buildBloatedEcommerceHtml();
    const compiled = compileHtml(html, "https://shop.acme.dev/catalog", 500);

    expect(compiled.tokens).toBeLessThanOrEqual(500);
    expect(countTokens(compiled.map)).toBe(compiled.tokens);
    expect(compiled.rawTokens).toBeGreaterThan(5000);
    expect(compiled.reductionPct).toBeGreaterThan(90);
    expect(compiled.map).toContain("URL: https://shop.acme.dev/catalog");
    expect(compiled.map).toContain("TITLE: Acme Dev Gear — Storefront Catalog");
    expect(compiled.map).toContain("INTERACTIVE:");
    expect(compiled.map).toContain("[1]");
    expect(compiled.map).not.toContain("Accept All Cookies");
    expect(compiled.map).not.toContain("Secret Hidden Button");
    expect(compiled.truncated).toBe(true);
    expect(compiled.map).toContain("call skim_scroll");
  });

  it("compiles a bloated SaaS dashboard under 500 tokens with >90% reduction", () => {
    const html = buildBloatedSaasDashboardHtml();
    const compiled = compileHtml(html, "https://app.pulsecloud.io/deployments", 500);

    expect(compiled.tokens).toBeLessThanOrEqual(500);
    expect(compiled.rawTokens).toBeGreaterThan(5000);
    expect(compiled.reductionPct).toBeGreaterThan(90);
    expect(compiled.map).toContain("Trigger Deploy");
    expect(compiled.map).toContain("# Production Deployments");
    expect(compiled.map).not.toContain("Accept Cookies");
  });

  it("formats login form interactive handles deterministically", () => {
    const html = buildLoginFormHtml();
    const compiled = compileHtml(html, "https://app.example.com/login", 500);

    expect(compiled.tokens).toBeLessThanOrEqual(500);
    expect(compiled.reductionPct).toBeGreaterThan(85);
    expect(compiled.map).toContain('[1] input[email] "Email address" (required)');
    expect(compiled.map).toContain('[2] input[password] "Password" (required)');
    expect(compiled.map).toContain('[3] checkbox "Remember this device" (checked)');
    expect(compiled.map).toContain('[4] button "Sign in"');
    expect(compiled.map).toContain('[5] link "Forgot password?" -> /reset');
    expect(compiled.map).toContain("# Sign in to your workspace");
  });

  it("strictly enforces tight custom token budgets (e.g. 150 tokens)", () => {
    const html = buildBloatedEcommerceHtml();
    const compiled = compileHtml(html, "https://shop.acme.dev/catalog", 150);

    expect(compiled.tokens).toBeLessThanOrEqual(150);
    expect(countTokens(compiled.map)).toBeLessThanOrEqual(150);
  });
});
