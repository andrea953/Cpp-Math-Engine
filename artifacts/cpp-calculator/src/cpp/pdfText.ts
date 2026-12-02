/**
 * Extract plain text from a PDF file in the browser using pdfjs-dist.
 *
 * Items are normalized into visual page coordinates via each page's viewport
 * transform (handling rotated / landscape pages and non-zero CropBoxes),
 * grouped into rows with an adaptive font-height tolerance and column-overlap
 * guard, and joined using horizontal gap metrics so kerned digits (e.g. "19" +
 * "94" or "$51," + "100.00") stay intact while table columns remain separated.
 *
 * pdfjs-dist (~500KB) is loaded lazily on first call so the initial bundle
 * stays small for users who never import a PDF.
 */

export interface RawPdfTextItem {
  str: string;
  transform?: number[];
  width?: number;
  height?: number;
  hasEOL?: boolean;
}

export interface PdfPageText {
  pageNumber: number;
  text: string;
  itemCount: number;
  lineCount: number;
}

export interface PdfExtractionResult {
  text: string;
  pageCount: number;
  pages: PdfPageText[];
}

interface ProjectedItem {
  str: string;
  linePos: number;
  inlinePos: number;
  width: number;
  fontHeight: number;
  leadingSpace: boolean;
  trailingSpace: boolean;
}

type Orientation = 0 | 90 | 180 | 270;

const IDENTITY_TRANSFORM = [1, 0, 0, -1, 0, 0];

/**
 * Multiply two 2D PDF affine transform matrices [a, b, c, d, e, f].
 * Matches pdfjs-dist's `Util.transform(m1, m2)` so coordinate normalization
 * can be unit-tested cleanly without instantiating the browser PDF worker.
 */
export function multiplyTransform(m1: readonly number[], m2: readonly number[]): number[] {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function classifyDirection(dx: number, dy: number): Orientation {
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? 0 : 180;
  }
  return dy >= 0 ? 90 : 270;
}

function projectToReadingSpace(
  x: number,
  y: number,
  orientation: Orientation,
): { linePos: number; inlinePos: number } {
  switch (orientation) {
    case 0:
      return { linePos: y, inlinePos: x };
    case 180:
      return { linePos: -y, inlinePos: -x };
    case 90:
      return { linePos: -x, inlinePos: y };
    case 270:
      return { linePos: x, inlinePos: -y };
  }
}

function horizontalOverlapRatio(a: ProjectedItem, b: ProjectedItem): number {
  const aStart = a.inlinePos;
  const aEnd = a.inlinePos + a.width;
  const bStart = b.inlinePos;
  const bEnd = b.inlinePos + b.width;
  const overlap = Math.min(aEnd, bEnd) - Math.max(aStart, bStart);
  if (overlap <= 0) return 0;
  const minWidth = Math.min(a.width, b.width);
  return minWidth > 0 ? overlap / minWidth : 0;
}

/**
 * Convert raw pdfjs TextContent items for a single page into visual text lines.
 * Pass `page.getViewport({ scale: 1 }).transform` as `viewportTransform` so
 * rotated pages, flipped CTMs, and shifted CropBoxes normalize to top-down
 * left-to-right visual coordinates.
 */
export function extractLinesFromTextItems(
  rawItems: ReadonlyArray<RawPdfTextItem | Record<string, unknown>>,
  viewportTransform: readonly number[] = IDENTITY_TRANSFORM,
): string[] {
  const normalized: Array<{
    str: string;
    x: number;
    y: number;
    dx: number;
    dy: number;
    width: number;
    fontHeight: number;
    leadingSpace: boolean;
    trailingSpace: boolean;
  }> = [];

  const orientationWeight: Record<Orientation, number> = {
    0: 0,
    90: 0,
    180: 0,
    270: 0,
  };

  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object" || !("str" in raw)) continue;
    const rawStr = String((raw as RawPdfTextItem).str ?? "");
    const str = rawStr.trim();
    if (!str) continue;

    const itemTransform = (raw as RawPdfTextItem).transform;
    const tx =
      Array.isArray(itemTransform) && itemTransform.length >= 6
        ? multiplyTransform(viewportTransform, itemTransform)
        : [10, 0, 0, -10, 0, 0];

    const x = tx[4];
    const y = tx[5];
    const dx = tx[0];
    const dy = tx[1];
    const rawHeight = Math.abs(Number((raw as RawPdfTextItem).height) || 0);
    const fontHeight =
      Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || rawHeight || 10;

    const rawWidth = Math.abs(Number((raw as RawPdfTextItem).width) || 0);
    const width = rawWidth > 0 ? rawWidth : str.length * fontHeight * 0.55;

    const dir = classifyDirection(dx, dy);
    orientationWeight[dir] += str.length;

    normalized.push({
      str,
      x,
      y,
      dx,
      dy,
      width,
      fontHeight,
      leadingSpace: /^\s/.test(rawStr),
      trailingSpace: /\s$/.test(rawStr),
    });
  }

  if (normalized.length === 0) return [];

  // Choose the page's dominant writing orientation (normally 0° after viewport
  // transform, but also recovers sideways scans whose /Rotate flag is wrong).
  let dominantOrientation: Orientation = 0;
  let maxWeight = -1;
  for (const dir of [0, 90, 180, 270] as const) {
    if (orientationWeight[dir] > maxWeight) {
      maxWeight = orientationWeight[dir];
      dominantOrientation = dir;
    }
  }

  const items: ProjectedItem[] = normalized.map((n) => {
    const { linePos, inlinePos } = projectToReadingSpace(
      n.x,
      n.y,
      dominantOrientation,
    );
    return {
      str: n.str,
      linePos,
      inlinePos,
      width: n.width,
      fontHeight: n.fontHeight,
      leadingSpace: n.leadingSpace,
      trailingSpace: n.trailingSpace,
    };
  });

  // Sort top-to-bottom, then left-to-right in reading coordinates
  items.sort((a, b) => a.linePos - b.linePos || a.inlinePos - b.inlinePos);

  // Cluster items into visual rows using adaptive font-height tolerance and a
  // horizontal-overlap guard so slight baseline offsets (e.g. bold <th> vs <td>
  // or subtle scan skew) stay on the same row while tightly stacked table rows
  // in the same column never merge.
  const rows: ProjectedItem[][] = [];
  let currentRow: ProjectedItem[] = [];
  let rowLineSum = 0;
  let rowFontSum = 0;

  for (const item of items) {
    if (currentRow.length === 0) {
      currentRow.push(item);
      rowLineSum = item.linePos;
      rowFontSum = item.fontHeight;
      continue;
    }

    const rowLineAvg = rowLineSum / currentRow.length;
    const rowFontAvg = rowFontSum / currentRow.length;
    const effectiveFont = Math.max(rowFontAvg, item.fontHeight);
    const tolerance = Math.max(3, Math.min(7, effectiveFont * 0.55));
    const delta = Math.abs(item.linePos - rowLineAvg);

    let belongsToRow = delta <= tolerance;
    if (belongsToRow && delta > Math.max(1.5, rowFontAvg * 0.2)) {
      // If this item sits noticeably below an existing item in the exact same
      // horizontal column, it belongs to the next table row rather than the
      // current row.
      const overlapsColumn = currentRow.some(
        (existing) => horizontalOverlapRatio(existing, item) > 0.25,
      );
      if (overlapsColumn) {
        belongsToRow = false;
      }
    }

    if (belongsToRow) {
      currentRow.push(item);
      rowLineSum += item.linePos;
      rowFontSum += item.fontHeight;
    } else {
      rows.push(currentRow);
      currentRow = [item];
      rowLineSum = item.linePos;
      rowFontSum = item.fontHeight;
    }
  }
  if (currentRow.length > 0) rows.push(currentRow);

  const lines: string[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.inlinePos - b.inlinePos);
    let line = row[0].str;
    for (let i = 1; i < row.length; i++) {
      const prev = row[i - 1];
      const curr = row[i];
      const gap = curr.inlinePos - (prev.inlinePos + prev.width);
      const charUnit = Math.max(prev.fontHeight, curr.fontHeight);

      if (
        !prev.trailingSpace &&
        !curr.leadingSpace &&
        gap <= Math.max(1.5, charUnit * 0.18)
      ) {
        // Adjacent/kerned fragments of the same token (e.g. "19" + "94" or "$51," + "100.00")
        line += curr.str;
      } else if (gap <= charUnit * 0.85) {
        line += " " + curr.str;
      } else {
        line += "\t" + curr.str;
      }
    }
    lines.push(line);
  }

  return lines;
}

let pdfjsPromise: Promise<typeof import("pdfjs-dist")> | null = null;

async function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const [pdfjsLib, workerModule] = await Promise.all([
        import("pdfjs-dist"),
        import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
      ]);
      pdfjsLib.GlobalWorkerOptions.workerSrc = workerModule.default;
      return pdfjsLib;
    })();
  }
  return pdfjsPromise;
}

export async function extractPdfDocument(file: File): Promise<PdfExtractionResult> {
  const pdfjsLib = await loadPdfjs();
  const buffer = await file.arrayBuffer();
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buffer) });
  const pdf = await loadingTask.promise;

  const pages: PdfPageText[] = [];
  try {
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      try {
        const viewport = page.getViewport({ scale: 1 });
        const content = await page.getTextContent();
        const rawItems = content.items as ReadonlyArray<
          RawPdfTextItem | Record<string, unknown>
        >;
        const nonEmptyCount = rawItems.reduce((acc, item) => {
          if (
            item &&
            typeof item === "object" &&
            "str" in item &&
            String((item as RawPdfTextItem).str ?? "").trim().length > 0
          ) {
            return acc + 1;
          }
          return acc;
        }, 0);
        const pageLines = extractLinesFromTextItems(rawItems, viewport.transform);
        pages.push({
          pageNumber: pageNum,
          text: pageLines.join("\n"),
          itemCount: nonEmptyCount,
          lineCount: pageLines.length,
        });
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await loadingTask.destroy();
  }

  const text = pages
    .map((p) => p.text)
    .filter((t) => t.length > 0)
    .join("\n\n");

  return {
    text,
    pageCount: pdf.numPages,
    pages,
  };
}

export async function extractPdfText(file: File): Promise<string> {
  const result = await extractPdfDocument(file);
  return result.text;
}
