import { encode } from "gpt-tokenizer";

/**
 * Counts exact BPE tokens using gpt-tokenizer locally (zero network/API calls).
 */
export function countTokens(text: string): number {
  if (!text) return 0;
  return encode(text).length;
}

/**
 * Computes percentage token reduction between raw and compiled token counts.
 */
export function reductionPercent(rawTokens: number, compiledTokens: number): number {
  if (rawTokens <= 0) return 0;
  const pct = ((rawTokens - compiledTokens) / rawTokens) * 100;
  return Math.round(Math.max(0, pct) * 10) / 10;
}

/**
 * Truncates a single line so that its token count never exceeds `maxTokens`.
 */
export function truncateLineToTokens(line: string, maxTokens: number): string {
  if (maxTokens <= 0) return "";
  if (countTokens(line) <= maxTokens) return line;
  const ellipsis = "...";
  const target = Math.max(1, maxTokens - countTokens(ellipsis));
  let lo = 0;
  let hi = line.length;
  let best = "";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = line.slice(0, mid).trimEnd();
    if (countTokens(candidate) <= target) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best ? `${best}${ellipsis}` : "";
}
