import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  extractLinesFromTextItems,
  multiplyTransform,
  type RawPdfTextItem,
} from "../pdfText";
import { parseSoc } from "../socParser";
import { pinYear, unpinTime } from "./_time";

beforeAll(() => pinYear(2026, 6, 15));
afterAll(() => unpinTime());

/** Standard portrait PDF viewport transform (scale 1, 612x792). */
const PORTRAIT_VP = [1, 0, 0, -1, 0, 792];

/** Standard 90-degree rotated viewport transform (612x792 -> 792x612). */
const ROTATE_90_VP = [0, 1, 1, 0, 0, 0];

/** Build a minimal valid 2-page PDF in memory for end-to-end pdfjs extraction tests. */
function buildTwoPagePdf({
  page1Stream,
  page2Stream,
  page1Rotate = 0,
  page2Rotate = 0,
}: {
  page1Stream: string;
  page2Stream: string;
  page1Rotate?: number;
  page2Rotate?: number;
}): Uint8Array {
  const objects: string[] = [];
  const addObj = (body: string) => {
    objects.push(body);
    return objects.length;
  };

  const fontId = addObj(
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  );
  const p1ContentId = addObj(
    `<< /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream`,
  );
  const p2ContentId = addObj(
    `<< /Length ${page2Stream.length} >>\nstream\n${page2Stream}\nendstream`,
  );

  const pagesId = 6;
  const p1Id = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Rotate ${page1Rotate} /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${p1ContentId} 0 R >>`,
  );
  const p2Id = addObj(
    `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Rotate ${page2Rotate} /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${p2ContentId} 0 R >>`,
  );
  addObj(`<< /Type /Pages /Kids [${p1Id} 0 R ${p2Id} 0 R] /Count 2 >>`);
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  let out = "%PDF-1.4\n";
  const offsets = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefOffset = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += String(offsets[i]).padStart(10, "0") + " 00000 n \n";
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new Uint8Array(Buffer.from(out, "binary"));
}

describe("pdfText — coordinate normalization & row grouping", () => {
  it("matches pdfjsLib.Util.transform for matrix multiplication", () => {
    const m1 = [0, 1, 1, 0, 10, 20];
    const m2 = [10, 0, 0, 10, 50, 700];
    expect(multiplyTransform(m1, m2)).toEqual(pdfjsLib.Util.transform(m1, m2));
  });

  it("glues kerned/split digits and currency tokens while keeping columns separated", () => {
    const items: RawPdfTextItem[] = [
      // "19" + "94" touching horizontally
      { str: "19", transform: [10, 0, 0, 10, 50, 700], width: 11, height: 10 },
      { str: "94", transform: [10, 0, 0, 10, 61.2, 700], width: 11, height: 10 },
      // "$51," + "100.00" touching horizontally, followed by single-spaced "M"
      { str: "$51,", transform: [10, 0, 0, 10, 240, 700], width: 19, height: 10 },
      { str: "100.00", transform: [10, 0, 0, 10, 259.5, 700], width: 31, height: 10 },
      { str: "M", transform: [10, 0, 0, 10, 294, 700], width: 8, height: 10 },
    ];

    const lines = extractLinesFromTextItems(items, PORTRAIT_VP);
    expect(lines).toEqual(["1994\t$51,100.00 M"]);
    expect(parseSoc(lines.join("\n")).records).toEqual([
      { year: 1994, pensionableEarnings: 51100 },
    ]);
  });

  it("keeps Year and dollar columns on the same row despite a 5pt baseline shift", () => {
    // Simulates bold <th> Year cell shifted 5pt vertically from <td> dollar cells
    const items: RawPdfTextItem[] = [
      { str: "1994", transform: [11, 0, 0, 11, 50, 700], width: 24, height: 11 },
      { str: "$800.00", transform: [10, 0, 0, 10, 170, 695], width: 36, height: 10 },
      { str: "$25,000.00", transform: [10, 0, 0, 10, 290, 695], width: 50, height: 10 },
      { str: "1995", transform: [11, 0, 0, 11, 50, 680], width: 24, height: 11 },
      { str: "$850.00", transform: [10, 0, 0, 10, 170, 675], width: 36, height: 10 },
      { str: "$26,000.00", transform: [10, 0, 0, 10, 290, 675], width: 50, height: 10 },
    ];

    const lines = extractLinesFromTextItems(items, PORTRAIT_VP);
    expect(parseSoc(lines.join("\n")).records).toEqual([
      { year: 1994, pensionableEarnings: 25000 },
      { year: 1995, pensionableEarnings: 26000 },
    ]);
  });

  it("never merges tightly stacked rows that overlap in the same column", () => {
    // Two rows separated by only 5pt vertically, directly above each other
    const items: RawPdfTextItem[] = [
      { str: "1994", transform: [10, 0, 0, 10, 50, 700], width: 22, height: 10 },
      { str: "$25,000.00", transform: [10, 0, 0, 10, 200, 700], width: 50, height: 10 },
      { str: "1995", transform: [10, 0, 0, 10, 50, 695], width: 22, height: 10 },
      { str: "$26,000.00", transform: [10, 0, 0, 10, 200, 695], width: 50, height: 10 },
    ];

    const lines = extractLinesFromTextItems(items, PORTRAIT_VP);
    expect(lines).toHaveLength(2);
    expect(parseSoc(lines.join("\n")).records).toEqual([
      { year: 1994, pensionableEarnings: 25000 },
      { year: 1995, pensionableEarnings: 26000 },
    ]);
  });

  it("recovers rows cleanly on a 90-degree rotated page", () => {
    const items: RawPdfTextItem[] = [
      { str: "1994", transform: [10, 0, 0, 10, 50, 700], width: 22, height: 10 },
      { str: "$800.00", transform: [10, 0, 0, 10, 170, 700], width: 36, height: 10 },
      { str: "$25,000.00", transform: [10, 0, 0, 10, 290, 700], width: 50, height: 10 },
      { str: "1995", transform: [10, 0, 0, 10, 50, 685], width: 22, height: 10 },
      { str: "$850.00", transform: [10, 0, 0, 10, 170, 685], width: 36, height: 10 },
      { str: "$26,000.00", transform: [10, 0, 0, 10, 290, 685], width: 50, height: 10 },
    ];

    const lines = extractLinesFromTextItems(items, ROTATE_90_VP);
    expect(parseSoc(lines.join("\n")).records).toEqual([
      { year: 1994, pensionableEarnings: 25000 },
      { year: 1995, pensionableEarnings: 26000 },
    ]);
  });
});

describe("pdfText — end-to-end 2-page PDF extraction with pdfjs-dist", () => {
  it("extracts both Page 1 (rotated/kerned) and Page 2 from a 2-page SOC PDF", async () => {
    // Page 1: rotated 90 degrees with kerned year digits ("19" + "94") and earlier years
    const page1Stream = [
      "BT /F1 10 Tf 50 700 Td (19) Tj 11.2 0 Td (94) Tj 108.8 0 Td ($800.00) Tj 120 0 Td ($25,000.00) Tj ET",
      "BT /F1 10 Tf 50 685 Td (1995) Tj 120 0 Td ($850.00) Tj 120 0 Td ($26,000.00) Tj ET",
      "BT /F1 10 Tf 50 670 Td (2019) Tj 120 0 Td ($2,748.90) Tj 120 0 Td ($57,400.00 M) Tj ET",
    ].join("\n");

    // Page 2: portrait with recent years
    const page2Stream = [
      "BT /F1 10 Tf 50 700 Td (2024) Tj 120 0 Td ($3,867.50) Tj 120 0 Td ($68,500.00 M) Tj ET",
      "BT /F1 10 Tf 50 685 Td (2025) Tj 120 0 Td ($4,034.10) Tj 120 0 Td ($71,300.00 M) Tj ET",
    ].join("\n");

    const pdfBytes = buildTwoPagePdf({
      page1Stream,
      page2Stream,
      page1Rotate: 90,
      page2Rotate: 0,
    });

    const task = pdfjsLib.getDocument({ data: pdfBytes });
    const pdf = await task.promise;
    expect(pdf.numPages).toBe(2);

    const pageTexts: string[] = [];
    try {
      for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
        const page = await pdf.getPage(pageNum);
        const vp = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const lines = extractLinesFromTextItems(
          content.items as RawPdfTextItem[],
          vp.transform,
        );
        pageTexts.push(lines.join("\n"));
        page.cleanup();
      }
    } finally {
      await task.destroy();
    }

    const parsed = parseSoc(pageTexts.join("\n\n"));
    expect(parsed.records).toEqual([
      { year: 1994, pensionableEarnings: 25000 },
      { year: 1995, pensionableEarnings: 26000 },
      { year: 2019, pensionableEarnings: 57400 },
      { year: 2024, pensionableEarnings: 68500 },
      { year: 2025, pensionableEarnings: 71300 },
    ]);
  });
});
