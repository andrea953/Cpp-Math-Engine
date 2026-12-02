/**
 * Service Canada Statement of Contributions (SOC) parser tests.
 *
 * Covers the cases that previously broke in production:
 *  (a) PDF row with year + multiple smaller numbers + Pensionable Earnings (largest)
 *  (b) Plain CSV `year,earnings`
 *  (c) Values containing `$` and thousands commas
 *  (d) Ambiguous CSV like `2023,999` (small earnings) — must NOT be corrupted
 *  (e) Duplicate years dedupe to last write
 *  (f) Garbage lines counted as skippedLines, no throw
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseSoc } from "../socParser";
import { pinYear, unpinTime } from "./_time";

beforeAll(() => pinYear(2026, 6, 15));
afterAll(() => unpinTime());

describe("SOC parser — Service Canada PDF row format", () => {
  it("picks pensionable earnings as the largest numeric token on the row", () => {
    // Row: Year | Total contrib | Base contrib | First addt'l contrib | Pensionable earnings
    const input = "2024\t3,217.50\t2,910.00\t307.50\t68500";
    const result = parseSoc(input);
    expect(result.records).toEqual([{ year: 2024, pensionableEarnings: 68500 }]);
    expect(result.parsedLines).toBe(1);
  });

  it("handles tab-separated rows from PDF copy-paste", () => {
    const input = `2022\t3,499.80\t3,166.65\t333.15\t64,900\n2023\t3,754.45\t3,407.40\t347.05\t66,600`;
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 2022, pensionableEarnings: 64900 },
      { year: 2023, pensionableEarnings: 66600 },
    ]);
  });
});

describe("SOC parser — CSV `year,earnings`", () => {
  it("parses a simple CSV", () => {
    const input = "2020,55000\n2021,58000\n2022,62000";
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 2020, pensionableEarnings: 55000 },
      { year: 2021, pensionableEarnings: 58000 },
      { year: 2022, pensionableEarnings: 62000 },
    ]);
  });

  it("parses CSV with a small earnings value (`2023,999`) without corruption", () => {
    const result = parseSoc("2023,999");
    expect(result.records).toEqual([{ year: 2023, pensionableEarnings: 999 }]);
  });

  it("parses CSV `2023,42000` correctly (does not merge into one number)", () => {
    const result = parseSoc("2023,42000");
    expect(result.records).toEqual([{ year: 2023, pensionableEarnings: 42000 }]);
  });
});

describe("SOC parser — currency and thousands separators", () => {
  it("handles `$42,000` as a single tokenized number", () => {
    const result = parseSoc("2024,$42,000");
    expect(result.records).toEqual([{ year: 2024, pensionableEarnings: 42000 }]);
  });

  it("handles `$1,234,567` (multi-group thousands)", () => {
    // Earnings are capped to <$1M by the parser, so this won't be picked up
    // as earnings — the test verifies that the comma-stripping pass doesn't
    // corrupt the line into a parse error.
    const result = parseSoc("2024,$1,234,567,68500");
    // The 68500 (smaller, plausible) is selected over the >$1M outlier.
    expect(result.records).toEqual([{ year: 2024, pensionableEarnings: 68500 }]);
  });

  it("handles whitespace-separated values from text copies", () => {
    const input = "2025  $71,300";
    const result = parseSoc(input);
    expect(result.records).toEqual([{ year: 2025, pensionableEarnings: 71300 }]);
  });
});

describe("SOC parser — Service Canada flag suffixes (M/S/B/A)", () => {
  // Service Canada flags individual SOC values with single-letter codes:
  // M = year's max reached, S = self-employed, B = below YBE, A = amended.
  // The flag is glued to the dollar value with a single space in the rendered
  // PDF, e.g. "$51,100.00 M". Without preprocessing, the tokenizer would
  // produce the unparseable token "$51100.00 M" and fall back to the
  // contribution amount instead of the pensionable earnings.

  it("strips trailing M flag and picks the pensionable earnings", () => {
    const input = "2013   $2,356.20    $2,356.20 $51,100.00 M";
    const result = parseSoc(input);
    expect(result.records).toEqual([{ year: 2013, pensionableEarnings: 51100 }]);
  });

  it("strips B flag (below year's basic exemption)", () => {
    const input = "2008   $0.00    $0.00   $0.00  B";
    const result = parseSoc(input);
    expect(result.records).toEqual([{ year: 2008, pensionableEarnings: 0 }]);
  });

  it("strips multiple flags on one row (S contribution + M earnings)", () => {
    const input = "2021   $3,771.90 S $381.00   $4,152.90 $61,600.00 M $61,600.00 M";
    const result = parseSoc(input);
    expect(result.records).toEqual([{ year: 2021, pensionableEarnings: 61600 }]);
  });

  it("parses a full Service Canada SOC PDF transcript end-to-end", () => {
    // Real layout from the user's "MICHAEL S VENTRESCA" SOC PDF (Mar 1983)
    const input = `2003               $14.18                                                            $14.18        $3,786.00
2004               $103.65                                                           $103.65       $5,594.00
2005               $171.12                                                           $171.12       $6,957.00
2008               $0.00                                                             $0.00         $0.00        B
2012               $2,306.70                                                         $2,306.70 $50,099.00
2013               $2,356.20                                                         $2,356.20 $51,100.00 M
2018               $2,593.80                                                         $2,593.80 $55,900.00 M
2019               $2,668.05         $80.85                                          $2,748.90 $57,400.00 M $57,400.00 M
2021               $3,771.90 S $381.00                                               $4,152.90 $61,600.00 M $61,600.00 M
2023               $6,246.90 S $1,262.00                                             $7,508.90 $66,600.00 M $66,600.00 M`;
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 2003, pensionableEarnings: 3786 },
      { year: 2004, pensionableEarnings: 5594 },
      { year: 2005, pensionableEarnings: 6957 },
      { year: 2008, pensionableEarnings: 0 },
      { year: 2012, pensionableEarnings: 50099 },
      { year: 2013, pensionableEarnings: 51100 },
      { year: 2018, pensionableEarnings: 55900 },
      { year: 2019, pensionableEarnings: 57400 },
      { year: 2021, pensionableEarnings: 61600 },
      { year: 2023, pensionableEarnings: 66600 },
    ]);
  });
});

describe("SOC parser — Tier 2 (YAMPE band) for 2024+", () => {
  // Service Canada SOC PDFs for 2024+ include a "Second additional pensionable
  // earnings" column for the YAMPE band (earnings between YMPE and YAMPE).
  // The engine expects ONE earnings number per year up to YAMPE, so the
  // parser must sum the regular pensionable earnings + second additional
  // pensionable earnings for 2024+ full SOC rows.

  it("sums Tier 1 pensionable + Tier 2 second additional for 2024 max earner", () => {
    // 2024: YMPE $68,500, YAMPE $73,200 (YAMPE−YMPE band = $4,700)
    // Columns: Year | Base | 1st add'l | 2nd add'l | Total | Pensionable | 1st add'l pensionable | 2nd add'l pensionable
    const input = "2024  $3,867.50  $307.50  $188.00  $4,363.00  $68,500.00 M  $68,500.00 M  $4,700.00 M";
    const result = parseSoc(input);
    expect(result.records).toEqual([{ year: 2024, pensionableEarnings: 73200 }]);
  });

  it("sums Tier 1 + Tier 2 for 2025 max earner", () => {
    // 2025: YMPE $71,300, YAMPE $81,200 (band = $9,900)
    const input = "2025  $4,034.10  $317.85  $396.00  $4,747.95  $71,300.00 M  $71,300.00 M  $9,900.00 M";
    const result = parseSoc(input);
    expect(result.records).toEqual([{ year: 2025, pensionableEarnings: 81200 }]);
  });

  it("does not double-count for a 2024 row with no Tier 2 earnings", () => {
    // Sub-YMPE earner — second additional pensionable earnings = $0
    const input = "2024  $2,500.00  $200.00  $0.00  $2,700.00  $50,000.00  $50,000.00  $0.00";
    const result = parseSoc(input);
    expect(result.records).toEqual([{ year: 2024, pensionableEarnings: 50000 }]);
  });

  it("does not add Tier 2 for a bare CSV `2024,earnings` row", () => {
    // CSV inputs already represent total YAMPE-level earnings — no second pass.
    const input = "2024,73200";
    const result = parseSoc(input);
    expect(result.records).toEqual([{ year: 2024, pensionableEarnings: 73200 }]);
  });
});

describe("SOC parser — duplicates", () => {
  it("dedupes by year, keeping the last occurrence", () => {
    const input = "2024,50000\n2024,55000\n2025,60000";
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 2024, pensionableEarnings: 55000 },
      { year: 2025, pensionableEarnings: 60000 },
    ]);
  });
});

describe("SOC parser — garbage lines", () => {
  it("skips header lines, blank lines, and unrecognized text without throwing", () => {
    const input = `Year\tEarnings
2020,55000

Some random label

2021,58000
???`;
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 2020, pensionableEarnings: 55000 },
      { year: 2021, pensionableEarnings: 58000 },
    ]);
    expect(result.skippedLines).toBeGreaterThan(0);
  });

  it("returns a warning when no records can be parsed", () => {
    const result = parseSoc("just some text\nnothing useful here");
    expect(result.records).toEqual([]);
    expect(result.warnings.length).toBeGreaterThan(0);
  });
});

describe("SOC parser — multi-page Service Canada PDF layouts & edge cases", () => {
  it("parses both pages of a 2-page Service Canada SOC without losing Page 1 or corrupting from headers/footers", () => {
    const input = `11/30/2025, 2:15 PM\tStatement of Contributions - Canada Pension Plan
Date of birth: March 15, 1976
Statement Date: November 30, 2025
Year\tBase contributions\tTotal contributions\tPensionable earnings
1994\t$400.00\t$400.00\t$12,500.00
1995\t$620.00\t$620.00\t$18,200.00
2018\t$2,593.80\t$2,593.80\t$55,900.00 M
2019\t$2,668.05\t$80.85\t$2,748.90\t$57,400.00 M\t$57,400.00 M
Page 1 of 2

11/30/2025, 2:15 PM\tStatement of Contributions - Canada Pension Plan
Year\tBase\t1st add'l\t2nd add'l\tTotal\tPensionable\t1st add'l\t2nd add'l
2020\t$2,898.00\t$210.00\t$3,108.00\t$58,700.00 M\t$58,700.00 M
2024\t$3,867.50\t$307.50\t$188.00\t$4,363.00\t$68,500.00 M\t$68,500.00 M\t$4,700.00 M
2025\t$4,034.10\t$317.85\t$396.00\t$4,747.95\t$71,300.00 M\t$71,300.00 M\t$9,900.00 M
Page 2 of 2`;

    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 1994, pensionableEarnings: 12500 },
      { year: 1995, pensionableEarnings: 18200 },
      { year: 2018, pensionableEarnings: 55900 },
      { year: 2019, pensionableEarnings: 57400 },
      { year: 2020, pensionableEarnings: 58700 },
      { year: 2024, pensionableEarnings: 73200 },
      { year: 2025, pensionableEarnings: 81200 },
    ]);
  });

  it("coalesces wrapped rows where Year appears on one line and amounts follow on the next", () => {
    const input = `1994
$800.00\t$800.00\t$25,000.00
1995
$850.00
$26,500.00 M`;
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 1994, pensionableEarnings: 25000 },
      { year: 1995, pensionableEarnings: 26500 },
    ]);
  });

  it("splits 2-column side-by-side SOC rows into separate years", () => {
    const input = `1994\t$800.00\t$25,000.00\t2010\t$2,163.15\t$47,200.00 M
1995\t$850.00\t$26,000.00\t2011\t$2,217.60\t$48,300.00 M`;
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 1994, pensionableEarnings: 25000 },
      { year: 1995, pensionableEarnings: 26000 },
      { year: 2010, pensionableEarnings: 47200 },
      { year: 2011, pensionableEarnings: 48300 },
    ]);
  });

  it("accepts genuine earnings in the $1,966–$2,027 range while rejecting year ranges", () => {
    const input = `Coverage period: 1966 - 2025
Summary for 2020 to 2025
1994\t$0.00\t$2,000.00
1995\t$1,980.00
1996, 2000`;
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 1994, pensionableEarnings: 2000 },
      { year: 1995, pensionableEarnings: 1980 },
      { year: 1996, pensionableEarnings: 2000 },
    ]);
  });

  it("handles dash/B below-exemption rows and French Canadian currency formatting", () => {
    const input = `1994\t—\t—\tB
2023\t3 754,45 $\t66 600,00 $ M`;
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 1994, pensionableEarnings: 0 },
      { year: 2023, pensionableEarnings: 66600 },
    ]);
  });

  it("stops before a YMPE Reference Table appendix so Page 1 client earnings are not overwritten", () => {
    const input = `1994\t$400.00\t$18,000.00
1995\t$500.00\t$21,000.00

YMPE Reference Table
1966\t$5,000.00
1994\t$34,400.00
1995\t$34,900.00`;
    const result = parseSoc(input);
    expect(result.records).toEqual([
      { year: 1994, pensionableEarnings: 18000 },
      { year: 1995, pensionableEarnings: 21000 },
    ]);
  });
});

