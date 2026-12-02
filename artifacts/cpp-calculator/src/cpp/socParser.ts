/**
 * Service Canada Statement of Contributions (SOC) parser.
 *
 * Accepts common formats:
 *  - Multi-page PDF transcripts extracted via pdfText.ts (portrait, landscape,
 *    2-column side-by-side tables, wrapped rows, English or French formatting)
 *  - Pasted text from the Service Canada SOC web page
 *  - CSV with columns: year, pensionable_earnings (or year,earnings)
 *  - Tab-separated text copied from a PDF table
 *
 * Returns parsed earnings records plus any warnings about lines we couldn't read.
 */

import type { EarningsRecord } from "./types";
import { YAMPE_HISTORY, YMPE_HISTORY } from "./constants";

/**
 * Year CPP2 (Tier 2) launched. SOC PDFs for 2024+ may include a
 * "Second additional pensionable earnings" column for the YAMPE band
 * (earnings between YMPE and YAMPE) — when present, those dollars must be
 * added to the regular pensionable-earnings column to obtain the total
 * YAMPE-level earnings the engine expects.
 */
const TIER2_LAUNCH_YEAR = 2024;

export interface SocParseResult {
  records: EarningsRecord[];
  warnings: string[];
  /** Number of lines parsed successfully */
  parsedLines: number;
  /** Number of lines that were skipped (header, blank, or unrecognized) */
  skippedLines: number;
}

function getMaxValidYear(): number {
  return new Date().getFullYear() + 1;
}

function looksLikeYear(n: number): boolean {
  return Number.isInteger(n) && n >= 1966 && n <= getMaxValidYear();
}

/**
 * Normalize typographic whitespace (NBSP, narrow NBSP, thin space) and minus
 * signs commonly found in PDF exports and French Service Canada statements.
 */
function normalizeUnicode(s: string): string {
  return s
    .replace(/[\u00A0\u2007\u2009\u202F]/g, " ")
    .replace(/\u2212/g, "-");
}

/**
 * Strip date, time, and "Page X of Y" metadata so document headers/footers
 * (e.g. "Date of birth: March 15, 1976", "11/30/2025, 2:15 PM", "Page 1 of 2")
 * never create bogus records or overwrite a real year's earnings.
 */
function stripDatesAndPageMeta(line: string): string {
  return line
    // English & French named-month dates: "March 15, 1976" / "Nov. 30, 2025" / "15 mars 1976"
    .replace(
      /\b(?:jan(?:uary|vier)?|feb(?:ruary)?|f[eé]v(?:rier)?|mar(?:ch|s)?|apr(?:il)?|avr(?:il)?|may|mai|jun(?:e)?|juin|jul(?:y)?|juil(?:let)?|aug(?:ust)?|ao[uû]t|sep(?:t(?:ember|embre)?)?|oct(?:ober|obre)?|nov(?:ember|embre)?|dec(?:ember)?|d[eé]c(?:embre)?)\.?\s+\d{1,2},?\s+\d{4}\b/gi,
      " ",
    )
    .replace(
      /\b\d{1,2}\s+(?:jan(?:uary|vier)?|feb(?:ruary)?|f[eé]v(?:rier)?|mar(?:ch|s)?|apr(?:il)?|avr(?:il)?|may|mai|jun(?:e)?|juin|jul(?:y)?|juil(?:let)?|aug(?:ust)?|ao[uû]t|sep(?:t(?:ember|embre)?)?|oct(?:ober|obre)?|nov(?:ember|embre)?|dec(?:ember)?|d[eé]c(?:embre)?)\.?,?\s+\d{4}\b/gi,
      " ",
    )
    // Numeric dates: YYYY-MM-DD, YYYY/MM/DD, MM/DD/YYYY, DD-MM-YYYY
    .replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, " ")
    .replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{4}\b/g, " ")
    // Timestamps: "2:15 PM", "14:30:00"
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?\b/gi, " ")
    // Page indicators: "Page 1 of 2", "Page 1/2", "Page 1 de 2"
    .replace(/\bpage\s+\d+\s*(?:of|\/|de)\s*\d+\b/gi, " ");
}

/**
 * Normalize French Canadian currency formatting ("66 600,00 $", "3 754,45 $")
 * into standard decimal notation without touching plain CSV rows ("2023,999").
 */
function normalizeFrenchCurrency(line: string): string {
  return line
    // Space-thousands with 2-digit decimal comma: "66 600,00" -> "66600.00"
    .replace(/\b(\d{1,3})\s(\d{3}),(\d{2})(?!\d)/g, "$1$2.$3")
    // Space-thousands directly before "$": "66 600 $" -> "66600 $"
    .replace(/\b(\d{1,3})\s(\d{3})(?=\s*\$)/g, "$1$2")
    // Decimal comma directly before "$": "500,00 $" -> "500.00 $"
    .replace(/\b(\d+),(\d{2})(?=\s*\$)/g, "$1.$2");
}

/**
 * Service Canada flags individual SOC values with single-letter codes:
 *   M = year's maximum pensionable earnings reached
 *   S = self-employed contribution
 *   B = below the year's basic exemption
 *   A = amended
 * Strip these flag letters when attached after a numeric/currency value.
 */
function stripSocFlags(s: string): string {
  return s.replace(/(\d(?:\s*\$)?)\s+([MSBA])\b/g, "$1");
}

/**
 * Detect a YMPE Reference Table appendix header (some Service Canada PDFs append
 * a historical YMPE table back to 1966 after the client's statement). Once we
 * have already parsed real client records, we stop at this heading so reference
 * values don't overwrite the client's actual earnings.
 */
function isYmpeReferenceTableHeader(line: string): boolean {
  return /\b(?:ympe\s+reference|reference\s+table.*ympe|year'?s\s+maximum\s+pensionable\s+earnings\s+(?:reference|table|history))\b/i.test(
    line,
  );
}

/**
 * Coalesce wrapped rows where a standalone 4-digit year appears on its own line
 * and its currency/numeric cells follow on the next line(s) (common in narrow
 * HTML-to-PDF exports or cell-per-line table copy-pastes).
 */
function coalesceWrappedRows(rawLines: string[]): string[] {
  const out: string[] = [];
  const isStandaloneYear = (s: string) =>
    /^\d{4}$/.test(s) && looksLikeYear(Number(s));
  const isValueContinuation = (s: string) => {
    if (!s || isStandaloneYear(s)) return false;
    // Must not start with a bare year followed by values (that's its own row)
    const leadingYear = s.match(/^(\d{4})(?:\s|,|\t)/);
    if (leadingYear && looksLikeYear(Number(leadingYear[1]))) return false;
    // Must consist solely of numeric/currency/dash/flag tokens and contain at
    // least one digit (or a standalone B flag for below-exemption rows)
    return /^[\s$\d,.\-–—MSBA]+$/.test(s) && /(?:\d|\bB\b)/.test(s);
  };

  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!isStandaloneYear(trimmed)) {
      out.push(rawLines[i]);
      continue;
    }

    const continuations: string[] = [];
    let j = i + 1;
    while (j < rawLines.length && continuations.length < 8) {
      const nextTrimmed = rawLines[j].trim();
      if (!nextTrimmed || !isValueContinuation(nextTrimmed)) break;
      continuations.push(nextTrimmed);
      j += 1;
    }

    if (continuations.length > 0) {
      out.push([trimmed, ...continuations].join("\t"));
      i = j - 1;
    } else {
      out.push(rawLines[i]);
    }
  }

  return out;
}

interface ParsedToken {
  value: number;
  raw: string;
  start: number;
  end: number;
  hasCurrencyOrFormat: boolean;
  isBareYearCandidate: boolean;
}

/**
 * Extract numeric tokens directly with original formatting metadata so we can
 * distinguish bare 4-digit years ("1994", "2010") from formatted dollar values
 * in the same numeric range ("$2,000.00", "1,980", "2000.00") and preserve
 * CSV delimiters like "2023,999" and "2023,42000".
 */
function tokenizeLine(line: string): ParsedToken[] {
  const tokens: ParsedToken[] = [];
  // Branch 1 matches complete thousands-grouped numbers (1-3 leading digits +
  // one or more ",ddd" groups) with optional "$" prefix and decimal part.
  // Branch 2 matches plain numbers (integers or decimals) with optional "$" prefix.
  const regex =
    /(?:\$\s*)?-?\b\d{1,3}(?:,\d{3})+(?:\.\d+)?(?!\d)|(?:\$\s*)?-?\b\d+(?:\.\d+)?/g;

  for (const m of line.matchAll(regex)) {
    const raw = m[0];
    const start = m.index ?? 0;
    const end = start + raw.length;
    const trailingDollar = /^ ?\$(?!\s*\d)/.test(line.slice(end));
    const numericStr = raw.replace(/[$,\s]/g, "");
    const value = Number(numericStr);
    if (!Number.isFinite(value)) continue;

    const hasCurrencyOrFormat =
      raw.includes("$") ||
      trailingDollar ||
      raw.includes(",") ||
      raw.includes(".");
    const isBareYearCandidate =
      !hasCurrencyOrFormat && /^\d{4}$/.test(numericStr) && looksLikeYear(value);

    tokens.push({
      value,
      raw,
      start,
      end,
      hasCurrencyOrFormat,
      isBareYearCandidate,
    });
  }

  return tokens;
}

/**
 * Split a line's tokens into one or more `(year, ...values)` segments so
 * 2-column side-by-side SOC layouts ("1994 $800 $25,000   2010 $2,163 $47,200")
 * yield both years cleanly instead of merging them into one row.
 */
function splitTokenSegments(line: string, tokens: ParsedToken[]): ParsedToken[][] {
  if (tokens.length < 4) return [tokens];

  const segments: ParsedToken[][] = [];
  let current: ParsedToken[] = [];
  let currentHasYear = false;
  let currentNonYearCount = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const hasFollowingValue =
      i + 1 < tokens.length && !tokens[i + 1].isBareYearCandidate;
    const betweenPrev =
      i > 0 ? line.slice(tokens[i - 1].end, tok.start) : "";
    const isRangeSeparator = /^\s*(?:-|–|—|to|à)\s*$/i.test(betweenPrev);

    if (
      currentHasYear &&
      currentNonYearCount >= 1 &&
      tok.isBareYearCandidate &&
      hasFollowingValue &&
      !isRangeSeparator
    ) {
      segments.push(current);
      current = [tok];
      currentHasYear = true;
      currentNonYearCount = 0;
      continue;
    }

    current.push(tok);
    if (!currentHasYear && tok.isBareYearCandidate) {
      currentHasYear = true;
    } else if (currentHasYear) {
      currentNonYearCount += 1;
    }
  }

  if (current.length > 0) segments.push(current);
  return segments;
}

function parseSegment(
  line: string,
  segment: ParsedToken[],
): EarningsRecord | null {
  if (segment.length < 2) return null;

  // Locate the year first (preferring a bare unformatted 4-digit year), then
  // consider every other token as a candidate contribution/earnings value.
  let yearToken: ParsedToken | null = null;
  const nonYearTokens: ParsedToken[] = [];

  for (const tok of segment) {
    if (yearToken === null && tok.isBareYearCandidate) {
      yearToken = tok;
      continue;
    }
    nonYearTokens.push(tok);
  }

  // Fallback for edge cases where the year itself had minor formatting
  if (yearToken === null) {
    for (let i = 0; i < nonYearTokens.length; i++) {
      if (looksLikeYear(nonYearTokens[i].value)) {
        yearToken = nonYearTokens.splice(i, 1)[0];
        break;
      }
    }
  }

  if (yearToken === null || nonYearTokens.length === 0) return null;

  // Service Canada SOC PDF rows show year + several smaller dollar amounts
  // (Total contribution, Base contribution, optional First/Second additional
  // contributions, optional First/Second additional earnings) plus the user's
  // Pensionable Earnings. Pensionable earnings (Tier 1, capped at YMPE) is
  // always the LARGEST value on the row because contributions and additional
  // sub-portions are by definition smaller than the gross earnings they're
  // computed from.
  let earningsToken: ParsedToken | null = null;
  for (const tok of nonYearTokens) {
    if (
      tok.value >= 0 &&
      tok.value < 1_000_000 &&
      (earningsToken === null || tok.value > earningsToken.value)
    ) {
      earningsToken = tok;
    }
  }

  if (earningsToken === null) return null;

  let earnings = earningsToken.value;
  const year = yearToken.value;

  // Guard against year-range headers like "1966 - 2025" or "Years 2020 to 2025"
  // while still accepting genuine earnings in the $1,966–$2,027 range when
  // formatted with currency/decimals/commas (e.g. "$2,000.00") or plain CSV
  // ("1994, 2000").
  if (
    looksLikeYear(earnings) &&
    !earningsToken.hasCurrencyOrFormat &&
    nonYearTokens.length === 1
  ) {
    const first =
      yearToken.start <= earningsToken.start ? yearToken : earningsToken;
    const second = first === yearToken ? earningsToken : yearToken;
    const between = line.slice(first.end, second.start);
    const isPlainDelimiter = /^\s*(?:,|\t)\s*$/.test(between);
    if (!isPlainDelimiter) {
      return null;
    }
  }

  // 2024+ SOC PDFs from Service Canada include a "Second additional
  // pensionable earnings" column for the YAMPE band (the slice between
  // YMPE and YAMPE). The engine expects ONE earnings number per year
  // representing the total pensionable earnings up to YAMPE — so when the
  // SOC row is rich enough to be a full PDF transcript (≥ 7 non-year
  // tokens, matching the 2024+ 8-column layout) we add the rightmost token
  // (the YAMPE band) to the Tier 1 max.
  if (year >= TIER2_LAUNCH_YEAR && nonYearTokens.length >= 7) {
    const ympe = YMPE_HISTORY[year];
    const yampe = YAMPE_HISTORY[year];
    if (ympe !== undefined && yampe !== undefined && yampe > ympe) {
      // Allow a $50 rounding buffer over the published YAMPE − YMPE band.
      const tier2Cap = yampe - ympe + 50;
      const last = nonYearTokens[nonYearTokens.length - 1].value;
      if (last > 0 && last < earnings && last <= tier2Cap) {
        earnings += last;
      }
    }
  }

  return { year, pensionableEarnings: earnings };
}

export function parseSoc(input: string): SocParseResult {
  const records: EarningsRecord[] = [];
  const warnings: string[] = [];
  let parsedLines = 0;
  let skippedLines = 0;

  const normalizedInput = normalizeUnicode(input);
  const rawLines = normalizedInput.split(/\r?\n/);
  const lines = coalesceWrappedRows(rawLines);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      skippedLines += 1;
      continue;
    }

    if (records.length > 0 && isYmpeReferenceTableHeader(line)) {
      skippedLines += lines.length - i;
      break;
    }

    const sanitized = stripDatesAndPageMeta(line);
    const prepared = stripSocFlags(normalizeFrenchCurrency(sanitized));
    const tokens = tokenizeLine(prepared);

    // Handle below-exemption / dash-only rows like "1994   —   —   B" or "1994   -   -"
    if (tokens.length === 1 && tokens[0].isBareYearCandidate) {
      const rest = sanitized.slice(tokens[0].end).trim();
      const dashCount = (rest.match(/[-–—]/g) ?? []).length;
      const hasBelowExemptionFlag = /\bB\b/.test(rest);
      const onlyDashesOrB = /^[\s\-–—B]+$/.test(rest);
      if (onlyDashesOrB && (hasBelowExemptionFlag || dashCount >= 2)) {
        records.push({ year: tokens[0].value, pensionableEarnings: 0 });
        parsedLines += 1;
        continue;
      }
    }

    if (tokens.length < 2) {
      skippedLines += 1;
      continue;
    }

    const segments = splitTokenSegments(prepared, tokens);
    let lineMatched = false;
    for (const seg of segments) {
      const rec = parseSegment(prepared, seg);
      if (rec) {
        records.push(rec);
        lineMatched = true;
      }
    }

    if (lineMatched) {
      parsedLines += 1;
    } else {
      skippedLines += 1;
    }
  }

  // Dedupe by year (keep the latest occurrence)
  const byYear = new Map<number, number>();
  for (const r of records) byYear.set(r.year, r.pensionableEarnings);
  const dedupedRecords = Array.from(byYear.entries())
    .map(([year, pensionableEarnings]) => ({ year, pensionableEarnings }))
    .sort((a, b) => a.year - b.year);

  if (dedupedRecords.length === 0) {
    warnings.push(
      "Could not detect any (year, earnings) pairs. Try CSV format: year,earnings — one per line.",
    );
  }

  return {
    records: dedupedRecords,
    warnings,
    parsedLines,
    skippedLines,
  };
}
