import "server-only";

/**
 * Text out of an uploaded knowledge-base document. FR-RTA-020, §11.1
 *
 * Plain text, CSV, JSON, DOCX and PDF are parsed. Legacy binary .doc has no
 * maintained parser; its text runs are recovered heuristically and the result
 * says so, so the assistant screen can tell the user the file was read
 * approximately rather than claim a clean import.
 *
 * An empty result is a real outcome ("no extractable text" — a scanned PDF, an
 * image-only deck) and is reported against the document, never indexed as an
 * empty string the user believes is in their knowledge base.
 */

export type DocumentFormat = "text" | "csv" | "json" | "docx" | "pdf" | "doc";

export interface ExtractedText {
  text: string;
  format: DocumentFormat;
  /** True when the text was recovered heuristically and may be incomplete. */
  approximate: boolean;
}

const EXTENSION_FORMAT: Record<string, DocumentFormat> = {
  txt: "text",
  md: "text",
  csv: "csv",
  tsv: "csv",
  json: "json",
  docx: "docx",
  pdf: "pdf",
  doc: "doc",
};

/**
 * The format from the MIME type, falling back to the extension. Browsers on
 * Windows commonly send CSV as `application/vnd.ms-excel` and unknown types as
 * `application/octet-stream`, so the extension is the tiebreaker.
 */
export function detectFormat(mime: string, filename = ""): DocumentFormat | null {
  const m = mime.toLowerCase().split(";")[0].trim();
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  if (m === "application/pdf") return "pdf";
  if (m === "application/vnd.openxmlformats-officedocument.wordprocessingml.document") return "docx";
  if (m === "application/msword") return "doc";
  if (m === "application/json") return "json";
  if (m === "text/csv" || m === "application/csv" || m === "text/tab-separated-values") return "csv";
  if (m === "application/vnd.ms-excel" && (ext === "csv" || ext === "tsv")) return "csv";
  if (m.startsWith("text/")) return EXTENSION_FORMAT[ext] === "csv" ? "csv" : "text";
  return EXTENSION_FORMAT[ext] ?? null;
}

export const ACCEPTED_DOCUMENT_EXTENSIONS = Object.keys(EXTENSION_FORMAT);

function decodeUtf8(bytes: Buffer): string {
  // Strip a BOM; Excel writes one on every "CSV UTF-8" save.
  const text = bytes.toString("utf8");
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * CSV rows become "header: value" lines, so a price list reads as sentences to
 * the embedding model instead of a bag of comma-separated tokens.
 */
function csvToText(raw: string): string {
  const delimiter = raw.split(/\r?\n/, 1)[0].includes("\t") ? "\t" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quoted) {
      if (c === '"' && raw[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delimiter) {
      row.push(cell.trim());
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && raw[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((v) => v)) rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell.trim());
  if (row.some((v) => v)) rows.push(row);
  if (rows.length === 0) return "";

  const [header, ...body] = rows;
  if (body.length === 0) return header.join(" | ");
  return body
    .map((r) => r.map((v, i) => (header[i] ? `${header[i]}: ${v}` : v)).filter(Boolean).join("; "))
    .join("\n");
}

/** Word 97–2003 stores text as UTF-16LE runs; recover the readable ones. */
function docHeuristic(bytes: Buffer): string {
  const utf16 = bytes.toString("utf16le");
  const runs = utf16.match(/[\p{L}\p{N}\p{P}\s]{4,}/gu) ?? [];
  return runs
    .map((r) => r.replace(/\s+/g, " ").trim())
    .filter((r) => r.length >= 4 && /[\p{L}]{2,}/u.test(r))
    .join("\n");
}

export async function extractText(bytes: Buffer, mime: string, filename = ""): Promise<ExtractedText> {
  const format = detectFormat(mime, filename);
  switch (format) {
    case "text":
      return { text: decodeUtf8(bytes), format, approximate: false };
    case "json":
      return { text: decodeUtf8(bytes), format, approximate: false };
    case "csv":
      return { text: csvToText(decodeUtf8(bytes)), format, approximate: false };
    case "docx": {
      const mammoth = await import("mammoth");
      const result = await mammoth.extractRawText({ buffer: bytes });
      return { text: result.value, format, approximate: false };
    }
    case "pdf": {
      const { extractText: pdfText, getDocumentProxy } = await import("unpdf");
      const pdf = await getDocumentProxy(new Uint8Array(bytes));
      const { text } = await pdfText(pdf, { mergePages: true });
      return { text: Array.isArray(text) ? text.join("\n") : text, format, approximate: false };
    }
    case "doc":
      return { text: docHeuristic(bytes), format, approximate: true };
    default:
      return { text: "", format: "text", approximate: false };
  }
}
