import { countTokens, reductionPercent, truncateLineToTokens } from "./tokenizer.js";

export interface InteractiveElement {
  ref: number;
  kind: string; // e.g. "button", "link", "input[email]", "textarea", "select", "checkbox"
  label: string;
  href?: string;
  value?: string;
  required?: boolean;
  disabled?: boolean;
  checked?: boolean;
  inViewport: boolean;
  top: number;
  left: number;
}

export interface ContentBlock {
  kind: "h1" | "h2" | "h3" | "h4" | "text" | "list" | "quote";
  text: string;
  inViewport: boolean;
}

export interface RawPageSnapshot {
  url: string;
  title: string;
  scrollY: number;
  maxScrollY: number;
  rawHtml: string;
  interactive: InteractiveElement[];
  content: ContentBlock[];
}

export interface CompiledPage {
  url: string;
  title: string;
  map: string;
  tokens: number;
  rawTokens: number;
  reductionPct: number;
  interactiveShown: number;
  interactiveTotal: number;
  contentShown: number;
  contentTotal: number;
  truncated: boolean;
  scrollY: number;
  maxScrollY: number;
  refs: Map<number, InteractiveElement>;
}

const COOKIE_NOISE_RE =
  /\b(cookie(s)?|consent|gdpr|ccpa|onetrust|cookiebot|accept all|reject all|manage preferences|privacy settings|we value your privacy)\b/i;

function cleanText(input: string, maxLen = 140): string {
  const collapsed = input.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

function compactHref(href: string | undefined, pageUrl: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("javascript:") || trimmed === "#") return undefined;
  try {
    const parsed = new URL(trimmed, pageUrl);
    const base = new URL(pageUrl);
    if (parsed.origin === base.origin) {
      const rel = `${parsed.pathname}${parsed.search}${parsed.hash}`;
      return rel.length > 64 ? `${rel.slice(0, 61)}...` : rel;
    }
    const full = `${parsed.hostname}${parsed.pathname}`;
    return full.length > 64 ? `${full.slice(0, 61)}...` : full;
  } catch {
    return trimmed.length > 64 ? `${trimmed.slice(0, 61)}...` : trimmed;
  }
}

export function formatInteractiveLine(el: InteractiveElement, pageUrl: string): string {
  const parts: string[] = [`[${el.ref}] ${el.kind}`];
  const label = cleanText(el.label, 80);
  if (label) {
    parts.push(`"${label.replace(/"/g, "'")}"`);
  }
  const flags: string[] = [];
  if (el.required) flags.push("required");
  if (el.disabled) flags.push("disabled");
  if (typeof el.checked === "boolean") flags.push(el.checked ? "checked" : "unchecked");
  if (el.value) flags.push(`val="${cleanText(el.value, 32).replace(/"/g, "'")}"`);
  if (flags.length > 0) {
    parts.push(`(${flags.join(", ")})`);
  }
  if (el.kind === "link") {
    const shortHref = compactHref(el.href, pageUrl);
    if (shortHref) {
      parts.push(`-> ${shortHref}`);
    }
  }
  return parts.join(" ");
}

export function formatContentLine(block: ContentBlock): string {
  const text = cleanText(block.text, 220);
  if (!text) return "";
  switch (block.kind) {
    case "h1":
      return `# ${text}`;
    case "h2":
      return `## ${text}`;
    case "h3":
    case "h4":
      return `### ${text}`;
    case "list":
      return `- ${text}`;
    case "quote":
      return `> ${text}`;
    default:
      return text;
  }
}

/**
 * Compiles a structured page snapshot into a deterministic `<maxTokens` text map.
 * Strictly guarantees `result.tokens <= maxTokens` (for `maxTokens >= 32`).
 */
export function compileSnapshot(
  snapshot: RawPageSnapshot,
  maxTokens = 500,
): CompiledPage {
  const budget = Math.max(32, Math.floor(maxTokens));
  const rawTokens = countTokens(snapshot.rawHtml);

  // Filter cookie/consent noise and deduplicate content against interactive labels
  const filteredInteractive = snapshot.interactive.filter((el) => {
    const label = el.label.trim();
    if (!label && el.kind === "link" && !el.href) return false;
    if (COOKIE_NOISE_RE.test(label) && label.length < 48) return false;
    return true;
  });

  const interactiveLabelSet = new Set(
    filteredInteractive.map((e) => cleanText(e.label, 80).toLowerCase()).filter(Boolean),
  );

  // Sort viewport-visible first while preserving document reading order within each group
  const orderedInteractive = [...filteredInteractive].sort((a, b) => {
    if (a.inViewport !== b.inViewport) return a.inViewport ? -1 : 1;
    if (a.top !== b.top) return a.top - b.top;
    return a.left - b.left;
  });

  const refs = new Map<number, InteractiveElement>();
  for (const el of orderedInteractive) {
    refs.set(el.ref, el);
  }

  const seenContent = new Set<string>();
  const orderedContent = [...snapshot.content]
    .filter((block) => {
      const txt = cleanText(block.text, 220);
      if (txt.length < 2) return false;
      if (COOKIE_NOISE_RE.test(txt)) return false;
      const key = txt.toLowerCase();
      if (seenContent.has(key)) return false;
      if (block.kind === "text" && interactiveLabelSet.has(key)) return false;
      seenContent.add(key);
      return true;
    })
    .sort((a, b) => (a.inViewport === b.inViewport ? 0 : a.inViewport ? -1 : 1));

  const titleClean = cleanText(snapshot.title || "(untitled)", 90);
  const urlClean = snapshot.url.length > 120 ? `${snapshot.url.slice(0, 117)}...` : snapshot.url;
  const headerLines = [`URL: ${urlClean}`, `TITLE: ${titleClean}`];

  // Reserve space for worst-case truncation footers so we never exceed `budget`
  const footerReserve = 16;
  const headerTokens = countTokens(headerLines.join("\n"));
  const available = Math.max(0, budget - headerTokens - footerReserve);

  const interactiveAllLines = orderedInteractive.map((el) =>
    formatInteractiveLine(el, snapshot.url),
  );
  const contentAllLines = orderedContent.map(formatContentLine).filter(Boolean);

  // Allocate ~60% budget to interactive elements and ~40% to content, borrowing surplus cleanly
  const baseInteractiveBudget =
    contentAllLines.length === 0 ? available : Math.floor(available * 0.6);
  const baseContentBudget = available - baseInteractiveBudget;

  const chosenInteractive: string[] = [];
  let interactiveUsed = 0;
  const interactiveHeaderTokens = countTokens("\nINTERACTIVE:\n");
  if (interactiveAllLines.length > 0 && baseInteractiveBudget > interactiveHeaderTokens) {
    interactiveUsed += interactiveHeaderTokens;
    for (const line of interactiveAllLines) {
      const t = countTokens(`${line}\n`);
      if (interactiveUsed + t <= baseInteractiveBudget) {
        chosenInteractive.push(line);
        interactiveUsed += t;
      } else {
        break;
      }
    }
  }

  // Roll unused interactive budget into content
  const contentBudget = baseContentBudget + Math.max(0, baseInteractiveBudget - interactiveUsed);
  const chosenContent: string[] = [];
  let contentUsed = 0;
  const contentHeaderTokens = countTokens("\nCONTENT:\n");
  if (contentAllLines.length > 0 && contentBudget > contentHeaderTokens) {
    contentUsed += contentHeaderTokens;
    for (const rawLine of contentAllLines) {
      const remaining = contentBudget - contentUsed;
      if (remaining < 4) break;
      const line =
        countTokens(`${rawLine}\n`) <= remaining
          ? rawLine
          : truncateLineToTokens(rawLine, Math.max(4, remaining - 1));
      if (!line) break;
      const t = countTokens(`${line}\n`);
      if (contentUsed + t <= contentBudget) {
        chosenContent.push(line);
        contentUsed += t;
      } else {
        break;
      }
    }
  }

  // If content left surplus budget and interactive still had remaining items, backfill interactive
  const leftoverForInteractive = Math.max(0, contentBudget - contentUsed);
  if (
    leftoverForInteractive > 8 &&
    chosenInteractive.length < interactiveAllLines.length
  ) {
    let extraUsed = 0;
    for (let i = chosenInteractive.length; i < interactiveAllLines.length; i++) {
      const line = interactiveAllLines[i];
      if (!line) break;
      const t = countTokens(`${line}\n`);
      if (extraUsed + t <= leftoverForInteractive) {
        chosenInteractive.push(line);
        extraUsed += t;
      } else {
        break;
      }
    }
  }

  const omittedInteractive = interactiveAllLines.length - chosenInteractive.length;
  const omittedContent = contentAllLines.length - chosenContent.length;
  const omittedTotal = omittedInteractive + omittedContent;

  const buildOutput = (
    intLines: string[],
    cntLines: string[],
    omitted: number,
  ): string => {
    const out: string[] = [...headerLines];
    if (intLines.length > 0) {
      out.push("INTERACTIVE:");
      out.push(...intLines);
    }
    if (cntLines.length > 0) {
      out.push("CONTENT:");
      out.push(...cntLines);
    }
    if (omitted > 0) {
      out.push(`... (+${omitted} more items, call skim_scroll)`);
    }
    return out.join("\n");
  };

  let map = buildOutput(chosenInteractive, chosenContent, omittedTotal);

  // Hard invariant guard: guarantee output tokens <= budget even on adversarial inputs
  while (countTokens(map) > budget && (chosenContent.length > 0 || chosenInteractive.length > 0)) {
    if (chosenContent.length > 0) {
      chosenContent.pop();
    } else if (chosenInteractive.length > 0) {
      chosenInteractive.pop();
    }
    const newOmitted =
      interactiveAllLines.length -
      chosenInteractive.length +
      (contentAllLines.length - chosenContent.length);
    map = buildOutput(chosenInteractive, chosenContent, newOmitted);
  }

  if (countTokens(map) > budget) {
    map = truncateLineToTokens(map, budget);
  }

  const tokens = countTokens(map);

  return {
    url: snapshot.url,
    title: snapshot.title,
    map,
    tokens,
    rawTokens,
    reductionPct: reductionPercent(rawTokens, tokens),
    interactiveShown: chosenInteractive.length,
    interactiveTotal: interactiveAllLines.length,
    contentShown: chosenContent.length,
    contentTotal: contentAllLines.length,
    truncated: omittedTotal > 0 || chosenInteractive.length < interactiveAllLines.length || chosenContent.length < contentAllLines.length,
    scrollY: snapshot.scrollY,
    maxScrollY: snapshot.maxScrollY,
    refs,
  };
}

/**
 * Self-contained browser DOM walker executed via CDP `Runtime.evaluate`.
 * Filters invisible nodes, cookie banners, scripts/SVGs, assigns sequential
 * `data-skim-ref` attributes, and returns a `RawPageSnapshot`.
 */
export const PAGE_EXTRACTION_SCRIPT = `(() => {
  const COOKIE_RE = /cookie|consent|gdpr|ccpa|onetrust|cookiebot/i;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;

  // Clear previous refs
  document.querySelectorAll('[data-skim-ref]').forEach((el) => el.removeAttribute('data-skim-ref'));

  const isIgnoredContainer = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const tag = cur.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'SVG' || tag === 'TEMPLATE') return true;
      if (cur.getAttribute('aria-hidden') === 'true') return true;
      const idCls = ((cur.id || '') + ' ' + (typeof cur.className === 'string' ? cur.className : '')).toLowerCase();
      if (COOKIE_RE.test(idCls) && cur !== document.body && cur !== document.documentElement) return true;
      cur = cur.parentElement;
    }
    return false;
  };

  const isVisible = (el) => {
    if (!el || isIgnoredContainer(el)) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity || '1') <= 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    return true;
  };

  const getLabel = (el) => {
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim();
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const txt = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ').trim();
      if (txt) return txt;
    }
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl && lbl.textContent && lbl.textContent.trim()) return lbl.textContent.trim();
    }
    const parentLabel = el.closest('label');
    if (parentLabel && parentLabel.textContent && parentLabel.textContent.trim()) {
      return parentLabel.textContent.trim();
    }
    const ph = el.getAttribute('placeholder');
    if (ph && ph.trim()) return ph.trim();
    const title = el.getAttribute('title');
    if (title && title.trim()) return title.trim();
    const alt = el.getAttribute('alt') || el.querySelector('img[alt]')?.getAttribute('alt');
    if (alt && alt.trim()) return alt.trim();
    const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (text) return text;
    return el.getAttribute('name') || '';
  };

  const interactiveSelector = 'a[href], button, input:not([type="hidden"]), textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [tabindex]:not([tabindex="-1"])';
  const rawNodes = Array.from(document.querySelectorAll(interactiveSelector));
  const candidates = [];

  for (const el of rawNodes) {
    if (!isVisible(el)) continue;
    const rect = el.getBoundingClientRect();
    const inViewport = rect.bottom >= 0 && rect.top <= vh && rect.right >= 0 && rect.left <= vw;
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    let kind = 'button';
    if (tag === 'a' || role === 'link') kind = 'link';
    else if (tag === 'textarea') kind = 'textarea';
    else if (tag === 'select') kind = 'select';
    else if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      kind = t === 'checkbox' || t === 'radio' ? t : 'input[' + t + ']';
    } else if (role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'tab') {
      kind = role;
    }

    const label = getLabel(el).slice(0, 120);
    const href = tag === 'a' ? (el.getAttribute('href') || undefined) : undefined;
    let value;
    if (tag === 'input' && !['password', 'checkbox', 'radio', 'submit', 'button'].includes((el.getAttribute('type') || '').toLowerCase())) {
      value = el.value ? String(el.value).slice(0, 48) : undefined;
    } else if (tag === 'textarea') {
      value = el.value ? String(el.value).slice(0, 48) : undefined;
    } else if (tag === 'select') {
      value = el.options?.[el.selectedIndex]?.text?.slice(0, 48) || undefined;
    }
    const checked =
      (tag === 'input' && ['checkbox', 'radio'].includes((el.getAttribute('type') || '').toLowerCase()))
        ? Boolean(el.checked)
        : (el.hasAttribute('aria-checked') ? el.getAttribute('aria-checked') === 'true' : undefined);

    candidates.push({
      el,
      kind,
      label,
      href,
      value,
      required: Boolean(el.required || el.getAttribute('aria-required') === 'true'),
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      checked,
      inViewport,
      top: Math.round(rect.top + window.scrollY),
      left: Math.round(rect.left + window.scrollX),
    });
  }

  // Sort viewport-visible first, then reading order, then stamp sequential data-skim-ref
  candidates.sort((a, b) => {
    if (a.inViewport !== b.inViewport) return a.inViewport ? -1 : 1;
    if (a.top !== b.top) return a.top - b.top;
    return a.left - b.left;
  });

  const interactive = candidates.map((item, idx) => {
    const ref = idx + 1;
    item.el.setAttribute('data-skim-ref', String(ref));
    return {
      ref,
      kind: item.kind,
      label: item.label,
      href: item.href,
      value: item.value,
      required: item.required,
      disabled: item.disabled,
      checked: item.checked,
      inViewport: item.inViewport,
      top: item.top,
      left: item.left,
    };
  });

  const contentSelector = 'h1, h2, h3, h4, p, li, blockquote, pre, dt, dd, figcaption';
  const content = [];
  for (const el of document.querySelectorAll(contentSelector)) {
    if (!isVisible(el)) continue;
    // Skip nav/footer list clutter unless inside main/article
    if ((el.closest('nav') || el.closest('footer')) && !el.closest('main') && !el.closest('article')) {
      continue;
    }
    const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (text.length < 2) continue;
    const rect = el.getBoundingClientRect();
    const inViewport = rect.bottom >= 0 && rect.top <= vh;
    const tag = el.tagName.toLowerCase();
    let kind = 'text';
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') kind = tag;
    else if (tag === 'li') kind = 'list';
    else if (tag === 'blockquote') kind = 'quote';
    content.push({ kind, text: text.slice(0, 260), inViewport });
  }

  return {
    url: window.location.href,
    title: document.title || '',
    scrollY: Math.round(window.scrollY || 0),
    maxScrollY: Math.max(0, Math.round((document.documentElement.scrollHeight || 0) - vh)),
    rawHtml: document.documentElement ? document.documentElement.outerHTML : '',
    interactive,
    content,
  };
})()`;

// ---------------------------------------------------------------------------
// Deterministic Offline HTML Fixture Compiler (Zero Browser Required for Tests)
// ---------------------------------------------------------------------------

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function parseAttr(attrString: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = attrString.match(re);
  if (!m) return undefined;
  return decodeHtmlEntities(m[1] ?? m[2] ?? m[3] ?? "");
}

function hasBoolAttr(attrString: string, name: string): boolean {
  return new RegExp(`(?:^|\\s)${name}(?:\\s*=|\\s|$)`, "i").test(attrString);
}

/**
 * Parses a raw HTML document string into a `RawPageSnapshot` deterministically
 * (stripping `<script>`, `<style>`, `<svg>`, `<noscript>`, hidden elements, and
 * cookie banners) so fixtures can be compiled & benchmarked offline.
 */
export function parseHtmlToSnapshot(html: string, url = "https://example.com"): RawPageSnapshot {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1] ? stripTags(titleMatch[1]) : "";

  // Strip non-content / invisible / cookie-banner subtrees
  let cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(
      /<(div|section|aside|dialog)\b[^>]*(?:id|class)\s*=\s*["'][^"']*(?:cookie|consent|gdpr|onetrust|cookiebot)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi,
      " ",
    )
    .replace(
      /<([a-z0-9]+)\b[^>]*(?:hidden\b|aria-hidden\s*=\s*["']true["']|style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden)[^"']*["'])[^>]*>[\s\S]*?<\/\1>/gi,
      " ",
    );

  // Extract explicit <label for="..."> mappings
  const labelFor = new Map<string, string>();
  const labelRe = /<label\b([^>]*)>([\s\S]*?)<\/label>/gi;
  let lm: RegExpExecArray | null;
  while ((lm = labelRe.exec(cleaned)) !== null) {
    const forId = parseAttr(lm[1] ?? "", "for");
    const txt = stripTags(lm[2] ?? "");
    if (forId && txt) labelFor.set(forId, txt);
  }

  // Extract interactive elements in document order
  const interactive: InteractiveElement[] = [];
  let ref = 1;
  let order = 0;

  const interactiveRe =
    /<(button|a|textarea|select)\b([^>]*)>([\s\S]*?)<\/\1>|<input\b([^>]*)\/?>/gi;
  let im: RegExpExecArray | null;
  while ((im = interactiveRe.exec(cleaned)) !== null) {
    order += 1;
    const inViewport = order <= 20;
    if (im[4] !== undefined) {
      // <input ...>
      const attrs = im[4];
      const type = (parseAttr(attrs, "type") ?? "text").toLowerCase();
      if (type === "hidden") continue;
      if (hasBoolAttr(attrs, "hidden") || parseAttr(attrs, "aria-hidden") === "true") continue;
      const id = parseAttr(attrs, "id");
      const label =
        parseAttr(attrs, "aria-label") ??
        (id ? labelFor.get(id) : undefined) ??
        parseAttr(attrs, "placeholder") ??
        parseAttr(attrs, "name") ??
        "";
      const kind = type === "checkbox" || type === "radio" ? type : `input[${type}]`;
      interactive.push({
        ref: ref++,
        kind,
        label,
        value: type === "password" ? undefined : parseAttr(attrs, "value"),
        required: hasBoolAttr(attrs, "required"),
        disabled: hasBoolAttr(attrs, "disabled"),
        checked: type === "checkbox" || type === "radio" ? hasBoolAttr(attrs, "checked") : undefined,
        inViewport,
        top: order * 40,
        left: 0,
      });
      continue;
    }

    const tag = (im[1] ?? "").toLowerCase();
    const attrs = im[2] ?? "";
    const inner = im[3] ?? "";
    if (hasBoolAttr(attrs, "hidden") || parseAttr(attrs, "aria-hidden") === "true") continue;

    if (tag === "a") {
      const href = parseAttr(attrs, "href");
      if (!href) continue;
      const label = parseAttr(attrs, "aria-label") ?? parseAttr(attrs, "title") ?? stripTags(inner);
      interactive.push({
        ref: ref++,
        kind: "link",
        label,
        href,
        disabled: hasBoolAttr(attrs, "disabled"),
        inViewport,
        top: order * 40,
        left: 0,
      });
    } else if (tag === "button") {
      const label = parseAttr(attrs, "aria-label") ?? parseAttr(attrs, "title") ?? stripTags(inner);
      interactive.push({
        ref: ref++,
        kind: "button",
        label,
        disabled: hasBoolAttr(attrs, "disabled"),
        inViewport,
        top: order * 40,
        left: 0,
      });
    } else if (tag === "textarea" || tag === "select") {
      const id = parseAttr(attrs, "id");
      const label =
        parseAttr(attrs, "aria-label") ??
        (id ? labelFor.get(id) : undefined) ??
        parseAttr(attrs, "placeholder") ??
        parseAttr(attrs, "name") ??
        "";
      interactive.push({
        ref: ref++,
        kind: tag,
        label,
        required: hasBoolAttr(attrs, "required"),
        disabled: hasBoolAttr(attrs, "disabled"),
        inViewport,
        top: order * 40,
        left: 0,
      });
    }
  }

  // Strip nav & footer before extracting semantic content
  const bodyOnly = cleaned
    .replace(/<(nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");

  const content: ContentBlock[] = [];
  const contentRe = /<(h1|h2|h3|h4|p|li|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let cm: RegExpExecArray | null;
  let cOrder = 0;
  while ((cm = contentRe.exec(bodyOnly)) !== null) {
    cOrder += 1;
    const tag = (cm[1] ?? "p").toLowerCase();
    const text = stripTags(cm[2] ?? "");
    if (text.length < 2) continue;
    const kind: ContentBlock["kind"] =
      tag === "h1" || tag === "h2" || tag === "h3" || tag === "h4"
        ? tag
        : tag === "li"
          ? "list"
          : tag === "blockquote"
            ? "quote"
            : "text";
    content.push({
      kind,
      text,
      inViewport: cOrder <= 15,
    });
  }

  return {
    url,
    title,
    scrollY: 0,
    maxScrollY: 1600,
    rawHtml: html,
    interactive,
    content,
  };
}

/**
 * Convenience helper to compile raw HTML directly into a `<maxTokens` map.
 */
export function compileHtml(html: string, url = "https://example.com", maxTokens = 500): CompiledPage {
  return compileSnapshot(parseHtmlToSnapshot(html, url), maxTokens);
}
