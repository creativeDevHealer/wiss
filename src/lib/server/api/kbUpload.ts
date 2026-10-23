import "server-only";
import { withUser, withServiceTx } from "../db";
import { route, readJson, field } from "../http";
import { problem, ProblemError } from "../problem";
import { requireAdmin } from "../auth";
import { readPlan } from "../quota";
import { drainSoon, enqueue, QUEUES } from "../jobs";
import { BUCKETS, getObject, signUpload } from "../storage";
import { ulid } from "../crypto";
import { ACCEPTED_DOCUMENT_EXTENSIONS, detectFormat, type DocumentFormat } from "../documents";
import { entitlementsFrom } from "../realtime/pipeline";
import { KB_MAX_BYTES } from "./assistant";

/**
 * Knowledge-base upload by signed URL. FR-RTA-020, §6.3
 *
 * The same shape as media capture: reserve, upload straight to the object
 * store, confirm. The file never passes through an API function, whose request
 * body a serverless host caps (Vercel: 4.5 MB) below the knowledge base's own
 * 10 MB limit — POST /assistant/kb still takes small files in one request.
 *
 * The document row is written only at confirmation, once the object exists, so
 * the list never shows a document that did not arrive. The storage key is
 * rebuilt from the caller's workspace and the reserved id on both legs, so a
 * confirmation cannot point a row at another tenant's object.
 */

const MIME_BY_FORMAT: Record<DocumentFormat, string> = {
  text: "text/plain",
  csv: "text/csv",
  json: "application/json",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  doc: "application/msword",
};

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

function acceptedFormat(filename: string, mime: string): DocumentFormat {
  const ext = (filename.split(".").pop() ?? "").toLowerCase();
  const format = detectFormat(mime || "application/octet-stream", filename);
  if (!format || !ACCEPTED_DOCUMENT_EXTENSIONS.includes(ext)) {
    throw new ProblemError("unsupported_media_type", "Unsupported document type.", {
      accepted: ACCEPTED_DOCUMENT_EXTENSIONS,
    });
  }
  return format;
}

function tooLarge(): ProblemError {
  return new ProblemError("payload_too_large", `Files must be at most ${KB_MAX_BYTES / 1024 / 1024} MB.`, {
    max_bytes: KB_MAX_BYTES,
  });
}

function kbKey(workspaceId: string, documentId: string): string {
  return `${workspaceId}/kb/${documentId}`;
}

/** POST /assistant/kb/upload {filename, bytes, mime} → a signed PUT for one document. */
export const POST_kbUpload = route(
  async ({ principal, request }) => {
    const body = await readJson(request);
    const filename = field.string(body, "filename", { max: 300 });
    const bytes = field.int(body, "bytes", { min: 0, max: Number.MAX_SAFE_INTEGER });
    const mime = field.optionalString(body, "mime", { max: 200 }) ?? "";
    // Writes are admin-only (RLS enforces it on the insert); refusing here
    // keeps a non-admin from parking orphan objects in storage through the
    // signed URL and then seeing an internal_error instead of the real reason.
    requireAdmin(principal);
    if (bytes === 0) throw problem.validation("The file is empty.", { code: "file_empty" });
    if (bytes > KB_MAX_BYTES) throw tooLarge();
    const format = acceptedFormat(filename, mime);

    const plan = await withUser(principal.userId, (db) => readPlan(db, principal.planCode));
    if (!entitlementsFrom(plan.features).kb) throw problem.planRequired("kb");

    const documentId = ulid();
    const contentType = MIME_BY_FORMAT[format];
    const upload = await signUpload(BUCKETS.kb, kbKey(principal.workspaceId, documentId), 900);
    return {
      document_id: documentId,
      upload_url: upload.url,
      upload_headers: upload.token
        ? { authorization: `Bearer ${upload.token}`, "content-type": contentType }
        : { "content-type": contentType },
      max_bytes: KB_MAX_BYTES,
    };
  },
  { status: 201 },
);

/** POST /assistant/kb/:id/complete {filename, mime} — the upload landed; index it. */
export const POST_kbComplete = route(
  async ({ principal, params, request }) => {
    requireAdmin(principal);
    const documentId = params.id;
    if (!ULID.test(documentId)) throw problem.notFound("document");
    const body = await readJson(request);
    const filename = field.string(body, "filename", { max: 300 });
    const format = acceptedFormat(filename, field.optionalString(body, "mime", { max: 200 }) ?? "");
    const mime = MIME_BY_FORMAT[format];

    const plan = await withUser(principal.userId, (db) => readPlan(db, principal.planCode));
    if (!entitlementsFrom(plan.features).kb) throw problem.planRequired("kb");

    // A repeated confirmation returns the document it already created.
    const existing = await withUser(principal.userId, (db) =>
      db.maybe<{ id: string; filename: string; bytes: number; created_at: string; indexed_at: string | null; index_error: string | null; approximate: boolean }>(
        `select id, filename, bytes, created_at, indexed_at, index_error, approximate
           from app.kb_documents where id = $1 and workspace_id = $2`,
        [documentId, principal.workspaceId],
      ),
    );
    if (existing) return docWire(existing, mime, format);

    const key = kbKey(principal.workspaceId, documentId);
    let size: number;
    try {
      size = (await getObject(BUCKETS.kb, key)).length;
    } catch {
      throw problem.conflict("The file has not arrived in storage yet. Upload it, then confirm.", {
        code: "upload_missing",
      });
    }
    if (size === 0) throw problem.validation("The file is empty.", { code: "file_empty" });
    if (size > KB_MAX_BYTES) throw tooLarge();

    const approximate = format === "doc";
    const row = await withUser(principal.userId, (db) =>
      db.one<{ id: string; filename: string; bytes: number; created_at: string }>(
        `insert into app.kb_documents
           (id, workspace_id, filename, mime, bytes, storage_key, uploaded_by, format, approximate)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         returning id, filename, bytes, created_at`,
        [documentId, principal.workspaceId, filename, mime, size, key, principal.userId, format, approximate],
      ),
    );

    // Tenant predicate: the job payload is the RLS-inserted document and the caller's workspace.
    await withServiceTx((db) =>
      enqueue(db, QUEUES.embed, { kind: "kb", document_id: row.id, workspace_id: principal.workspaceId }),
    );
    // Index now, not at the next cron tick: the screen polls "Processing"
    // every 4 seconds, and a minute of queue latency reads as a hang.
    drainSoon([QUEUES.embed]);

    return docWire({ ...row, indexed_at: null, index_error: null, approximate }, mime, format);
  },
);

/** The shape POST /assistant/kb returns, so the screen treats both paths alike. */
function docWire(
  row: { id: string; filename: string; bytes: number; created_at: string; indexed_at: string | null; index_error: string | null; approximate: boolean },
  mime: string,
  format: DocumentFormat,
) {
  return {
    id: row.id,
    filename: row.filename,
    name: row.filename,
    bytes: Number(row.bytes),
    size: Number(row.bytes),
    mime,
    format,
    approximate: row.approximate,
    index_status: row.index_error ? "failed" : row.indexed_at ? "indexed" : "pending",
    indexed_at: row.indexed_at,
    index_error: row.index_error,
    created_at: row.created_at,
  };
}
