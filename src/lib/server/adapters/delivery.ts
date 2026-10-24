import "server-only";
import { isPhoneAccountEmail } from "../../phoneAuth";
import { createHmac } from "node:crypto";
import { env } from "../env";
import { safeEqual } from "../crypto";
import { log } from "../log";
import type { Locale } from "@/lib/i18n/config";
import { translate } from "@/lib/i18n/translate";
import { summaryTextLines } from "@/lib/summaryText";
import { noteRefusal, operatorDetail, parseObject, providerErrorCode, transportKind } from "./failure";

/**
 * Email and WhatsApp. §13.3, §13.4
 *
 * Both return a provider message id on success and throw a classified
 * DeliveryError on failure, because the caller has to distinguish an address
 * that will never accept mail (suppress it) from a transient failure (retry)
 * from a deployment that cannot send at all (report it) — and a provider's own
 * error string is not a classification.
 *
 * No silent stubs. A missing credential used to fall through to the stub
 * adapters, which logged a line and returned "sent": a production deploy
 * without WhatsApp credentials recorded every summary as delivered. Stubs are
 * now selected only by USE_STUB_PROVIDERS; otherwise an unconfigured channel
 * throws `not_configured`, the delivery settles `failed` with that code, and
 * capabilities() names it (env.ts).
 */

export class DeliveryError extends Error {
  readonly retryable: boolean;
  readonly code: string;
  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = "DeliveryError";
    this.code = code;
    this.retryable = retryable;
  }
}

// ---------------------------------------------------------------------------
// Email rendering. §13.3
//
// Table-based HTML with inlined CSS, dir="rtl" for Hebrew, per-block direction
// for mixed content, and a plain-text alternative generated from the same
// source. [FR-DLV-011]
//
// Latin runs and numerals are wrapped in <bdi>. Email clients have the worst
// bidi support of any surface this product renders to, so this is the one place
// to over-specify. [NFR-005] Physical alignment (text-align:right) is correct
// here and only here: mail clients ignore logical properties.
// ---------------------------------------------------------------------------
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

const LATIN_RUN = /[A-Za-z0-9][A-Za-z0-9 .,:/@_+-]*[A-Za-z0-9]|[A-Za-z0-9]/g;

/**
 * Wraps Latin and numeric runs so a bidi-naive client cannot reorder them.
 * The runs are found in the raw text and each piece escaped on its own:
 * escaping first let the digits of an entity count as a run, so "workspace's"
 * went out as "&#<bdi>39</bdi>;" and showed as a literal &#39;.
 */
export function isolateRuns(text: string): string {
  let html = "";
  let last = 0;
  for (const m of text.matchAll(LATIN_RUN)) {
    html += `${escapeHtml(text.slice(last, m.index))}<bdi>${escapeHtml(m[0])}</bdi>`;
    last = m.index + m[0].length;
  }
  return html + escapeHtml(text.slice(last));
}

/** Preserve the summary's topic hierarchy without trusting model-supplied markup. */
export function summaryHtml(text: string): string {
  return summaryTextLines(text).map(({ label, body }) =>
    `${label ? `<strong>${isolateRuns(label)}:</strong> ` : ""}${isolateRuns(body)}`,
  ).join("<br>");
}

interface Palette {
  dir: "rtl" | "ltr";
  align: "right" | "left";
}

function palette(rtl: boolean): Palette {
  return { dir: rtl ? "rtl" : "ltr", align: rtl ? "right" : "left" };
}

function row(p: Palette, html: string, style: string): string {
  return `<tr><td style="text-align:${p.align};direction:${p.dir};${style}">${html}</td></tr>`;
}

function shell(p: Palette, lang: string, preheader: string, body: string, footer: string, flush = false, appUrl = env.appUrl): string {
  const logoUrl = new URL("/brand/email-logo-white.png", appUrl).href;
  const content = body + footer;
  return `<!doctype html>
<html dir="${p.dir}" lang="${lang}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#eef3f1;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#eef3f1;padding:24px 0;">
<tr><td align="center">
<table role="presentation" width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#ffffff;border:1px solid #dce6e2;border-radius:8px;padding:0;font-family:'Talent FS','Segoe UI','Arial Hebrew','Noto Sans Hebrew',Arial,Helvetica,sans-serif;overflow:hidden;">
<tr><td style="padding:22px 32px 18px 32px;background:#2563eb;border-radius:8px 8px 0 0;text-align:${p.align};direction:${p.dir};">
  <img src="${escapeHtml(logoUrl)}" width="140" height="56" alt="Wiss.ai" style="display:block;height:auto;border:0;outline:none;text-decoration:none;margin:${p.dir === "rtl" ? "0 0 0 auto" : "0 auto 0 0"};">
</td></tr>
${flush ? content : `<tr><td style="padding:32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${content}</table></td></tr>`}
</table>
</td></tr></table>
</body></html>`;
}

function section(p: Palette, heading: string, items: string[]): string {
  if (!items.length) return "";
  const rows = items
    .map((item) =>
      row(p, `• ${item}`, "padding:5px 0;font-size:15px;line-height:1.6;color:#1f2933;"),
    )
    .join("");
  return (
    row(p, escapeHtml(heading), "padding-top:22px;padding-bottom:6px;font-size:13px;font-weight:bold;color:#475569;letter-spacing:0.02em;") +
    `<tr><td><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table></td></tr>`
  );
}

function button(p: Palette, label: string, url: string): string {
  return `<tr><td style="padding-top:28px;text-align:${p.align};">
    <a href="${escapeHtml(url)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-size:14px;">${escapeHtml(label)}</a>
  </td></tr>`;
}

export interface SummaryActionItem {
  text: string;
  owner: string | null;
  /** Already formatted for display, or null. */
  due: string | null;
}

export interface SummaryEmailInput {
  title: string;
  dateLabel: string;
  timeLabel?: string | null;
  durationLabel: string;
  participants: string[];
  overview: string;
  keyPoints: string[];
  decisions: string[];
  openQuestions: string[];
  /**
   * The template's own sections (FR-SUM-005) — a sales call's objections and
   * next steps, a standup's per-person updates — already labelled and ordered.
   */
  sections?: { heading: string; items: string[] }[];
  actionItems: SummaryActionItem[];
  deepLink: string;
  rtl: boolean;
  /** The landing page for the in-body unsubscribe link. [FR-DLV-013] */
  unsubscribeUrl: string;
}

/** @deprecated name kept for existing imports; the shape is SummaryEmailInput. */
export type SummaryEmail = SummaryEmailInput;

/**
 * The summary email's fixed words, from the capture dictionary (cap.mail.summary,
 * C22). Summary emails follow the meeting's language, so `rtl` picks it.
 */
function summaryLabels(locale: Locale) {
  const k = (key: string) => translate(locale, `cap.mail.summary.${key}`);
  return {
    eyebrow: k("eyebrow"),
    fallbackTitle: k("fallbackTitle"),
    meetingWith: k("meetingWith"),
    when: k("when"),
    duration: k("duration"),
    overview: k("overview"),
    keyPoints: k("keyPoints"),
    decisions: k("decisions"),
    openQuestions: k("openQuestions"),
    actions: k("actions"),
    owner: k("owner"),
    unassigned: k("unassigned"),
    due: k("due"),
    open: k("open"),
    why: k("why"),
    unsubscribe: k("unsubscribe"),
  };
}

/**
 * The full structured summary. [FR-DLV-010] Overview, key points, decisions,
 * open questions and every open action item with its owner and due date, a
 * link back to the workspace, and — from the same inputs — the plain-text
 * alternative. [FR-DLV-011]
 */
export function renderSummaryEmail(input: SummaryEmailInput): { html: string; text: string; subject: string } {
  const p = palette(input.rtl);
  const t = summaryLabels(input.rtl ? "he" : "en");
  const title = input.title.trim() || t.fallbackTitle;
  const when = [input.dateLabel, input.timeLabel].filter(Boolean).join(" ");
  const participants = input.participants.map((name) => name.trim()).filter(Boolean);
  const participantLabel = participants.slice(0, 6).join(", ") + (participants.length > 6 ? ` +${participants.length - 6}` : "");
  const meta = [when, input.durationLabel].filter(Boolean).join(" · ");

  const actionLine = (a: SummaryActionItem, html: boolean) => {
    const esc = html ? isolateRuns : (s: string) => s;
    const owner = a.owner ? `${t.owner}: ${esc(a.owner)}` : t.unassigned;
    const due = a.due ? ` · ${t.due} ${html ? `<bdi>${escapeHtml(a.due)}</bdi>` : a.due}` : "";
    return `${esc(a.text)} — ${owner}${due}`;
  };

  const detailRows = [
    participantLabel ? [t.meetingWith, participantLabel] : null,
    when ? [t.when, when] : null,
    input.durationLabel ? [t.duration, input.durationLabel] : null,
  ].filter((item): item is string[] => !!item);

  const detailGrid = detailRows.length
    ? `<tr><td style="padding:18px 32px 4px 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #dbe7e2;border-radius:8px;background:#f8fbfa;">
        ${detailRows
          .map(
            ([label, value]) =>
              `<tr><td style="padding:10px 14px;font-size:12px;color:#64748b;text-align:${p.align};direction:${p.dir};width:34%;">${escapeHtml(label)}</td><td style="padding:10px 14px;font-size:14px;color:#0f172a;text-align:${p.align};direction:${p.dir};font-weight:bold;">${isolateRuns(value)}</td></tr>`,
          )
          .join("")}
      </table></td></tr>`
    : "";

  const body =
    row(p, escapeHtml(t.eyebrow), "padding:28px 32px 8px 32px;font-size:12px;font-weight:bold;color:#2563eb;text-transform:uppercase;letter-spacing:0.08em;") +
    row(p, isolateRuns(title), "padding:0 32px 4px 32px;font-size:24px;line-height:1.25;font-weight:bold;color:#0f172a;") +
    (meta ? row(p, `<bdi>${escapeHtml(meta)}</bdi>`, "padding:0 32px 8px 32px;font-size:13px;color:#64748b;") : "") +
    detailGrid +
    `<tr><td style="padding:0 32px 0 32px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">` +
    (input.overview
      ? row(p, escapeHtml(t.overview), "padding-top:14px;padding-bottom:6px;font-size:13px;font-weight:bold;color:#475569;") +
        row(p, summaryHtml(input.overview), "font-size:15px;line-height:1.7;color:#1f2933;")
      : "") +
    section(p, t.keyPoints, input.keyPoints.map(summaryHtml)) +
    section(p, t.decisions, input.decisions.map(isolateRuns)) +
    section(p, t.openQuestions, input.openQuestions.map(isolateRuns)) +
    (input.sections ?? []).map((s) => section(p, s.heading, s.items.map(isolateRuns))).join("") +
    section(p, t.actions, input.actionItems.map((a) => actionLine(a, true))) +
    button(p, t.open, input.deepLink) +
    `</table></td></tr>`;

  const footer =
    row(p, escapeHtml(t.why), "padding:28px 32px 0 32px;font-size:12px;color:#94a3b8;") +
    row(
      p,
      `<a href="${escapeHtml(input.unsubscribeUrl)}" style="color:#94a3b8;">${escapeHtml(t.unsubscribe)}</a>`,
      "padding:6px 32px 28px 32px;font-size:12px;color:#94a3b8;",
    );

  const block = (heading: string, items: string[]) => (items.length ? ["", heading, ...items.map((i) => `- ${i}`)] : []);

  // Generated from the same inputs, so the two cannot drift. [FR-DLV-011]
  const text = [
    title,
    meta,
    ...(participantLabel ? ["", `${t.meetingWith}: ${participantLabel}`] : []),
    ...(when ? [`${t.when}: ${when}`] : []),
    ...(input.durationLabel ? [`${t.duration}: ${input.durationLabel}`] : []),
    ...(input.overview ? ["", t.overview, input.overview] : []),
    ...block(t.keyPoints, input.keyPoints),
    ...block(t.decisions, input.decisions),
    ...block(t.openQuestions, input.openQuestions),
    ...(input.sections ?? []).flatMap((s) => block(s.heading, s.items)),
    ...block(t.actions, input.actionItems.map((a) => actionLine(a, false))),
    "",
    `${t.open}: ${input.deepLink}`,
    "",
    t.why,
    `${t.unsubscribe}: ${input.unsubscribeUrl}`,
  ]
    .filter((line, i, all) => !(line === "" && all[i - 1] === ""))
    .join("\n")
    .trim();

  return { html: shell(p, input.rtl ? "he" : "en", input.overview.slice(0, 120), body, footer, true, input.deepLink), text, subject: title };
}

export interface NoticeEmailInput {
  title: string;
  lines: string[];
  cta?: { label: string; url: string } | null;
  rtl: boolean;
  footer: { text: string; linkLabel?: string; linkUrl?: string };
}

/** Short transactional mail: account links and event notifications. FR-NOT-003 */
export function renderNoticeEmail(input: NoticeEmailInput): { html: string; text: string; subject: string } {
  const p = palette(input.rtl);
  const body =
    row(p, isolateRuns(input.title), "font-size:19px;font-weight:bold;color:#0f172a;padding-bottom:10px;") +
    input.lines
      .filter(Boolean)
      .map((l) => row(p, isolateRuns(l), "font-size:15px;line-height:1.7;color:#1f2933;padding-bottom:6px;"))
      .join("") +
    (input.cta ? button(p, input.cta.label, input.cta.url) : "");
  const footer =
    (input.footer.text ? row(p, escapeHtml(input.footer.text), "padding-top:28px;font-size:12px;color:#94a3b8;") : "") +
    (input.footer.linkUrl && input.footer.linkLabel
      ? row(
          p,
          `<a href="${escapeHtml(input.footer.linkUrl)}" style="color:#94a3b8;">${escapeHtml(input.footer.linkLabel)}</a>`,
          "padding-top:6px;font-size:12px;color:#94a3b8;",
        )
      : "");
  const text = [
    input.title,
    "",
    ...input.lines.filter(Boolean),
    ...(input.cta ? ["", `${input.cta.label}: ${input.cta.url}`] : []),
    "",
    input.footer.text,
    ...(input.footer.linkUrl ? [`${input.footer.linkLabel ?? ""}: ${input.footer.linkUrl}`] : []),
  ].join("\n");
  return { html: shell(p, input.rtl ? "he" : "en", input.lines[0] ?? input.title, body, footer), text, subject: input.title };
}

// ---------------------------------------------------------------------------
// Transport, shared by the three senders
//
// Every request is bounded, and every way it can fail becomes a classified
// DeliveryError: the delivery job keys its retry on `retryable`, and a raw
// TimeoutError or SyntaxError carries none. A provider's own words never go in
// the message — it reaches the job row, and a refusal can quote the address or
// the summary — only the status and the provider's code do. The full body goes
// to the redacting log (failure.ts).
// ---------------------------------------------------------------------------
const SEND_TIMEOUT_MS = 20_000;

/** 408, 409, 425, 429 and 5xx are worth another attempt; any other 4xx is our request's fault and would fail again. */
function retryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

/** A request that produced no usable response: timed out, aborted, or unreachable. Always retryable. */
function transportFailure(provider: string, err: unknown): DeliveryError {
  const kind = transportKind(err);
  log.warn("delivery request did not complete", { provider, kind });
  const what = kind === "timeout" ? "timed out" : kind === "aborted" ? "request aborted" : "unreachable";
  return new DeliveryError("send_failed", `${provider} ${what}`, true);
}

async function post(provider: string, url: string, init: Omit<RequestInit, "method" | "signal">): Promise<Response> {
  try {
    return await fetch(url, { ...init, method: "POST", signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  } catch (err) {
    throw transportFailure(provider, err);
  }
}

/**
 * A refusal, read once: the body for classification here and for the log, and
 * "provider status (code)" as the message. `codeOf` finds the provider's code;
 * Resend names its errors in a field providerErrorCode does not read.
 */
async function refusal(
  provider: string,
  res: Response,
  codeOf: (body: string) => string | null = providerErrorCode,
): Promise<{ body: string; code: string | null; message: string }> {
  const body = await res.text().catch(() => "");
  const code = codeOf(body);
  noteRefusal(provider, res.status, body, { provider_code: code });
  return { body, code, message: `${provider} ${operatorDetail(res.status, code)}` };
}

/** A 2xx body as a JSON object, or null; a failure to read it is a transport failure like any other. */
async function acceptedBody(provider: string, res: Response): Promise<Record<string, unknown> | null> {
  try {
    return parseObject(await res.text());
  } catch (err) {
    throw transportFailure(provider, err);
  }
}

/**
 * A 2xx that names no message. The provider may well have sent it, but nothing
 * could match its webhooks to the row, so it is not recorded as sent. Whether a
 * retry is safe depends on the provider's idempotency, so the caller says.
 */
function unnamedMessage(provider: string, status: number, retryable: boolean): DeliveryError {
  log.warn("provider accepted a message without naming it", { provider, status });
  return new DeliveryError("send_failed", `${provider} ${status} without a message id`, retryable);
}

// ---------------------------------------------------------------------------
// Email transport
// ---------------------------------------------------------------------------
export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey: string;
  /**
   * The List-Unsubscribe target. `oneClick` adds RFC 8058's
   * List-Unsubscribe-Post, which is only honest when the URL accepts the POST.
   */
  unsubscribe?: { url: string; oneClick: boolean } | null;
  /**
   * @deprecated the earlier field, still used by callers outside this area:
   * a List-Unsubscribe target without one-click (a settings page, not a POST
   * endpoint). Ignored when `unsubscribe` is given.
   */
  unsubscribeUrl?: string;
  /** Provider tags, echoed on webhooks. ASCII letters, digits, _ and - only. */
  tags?: Record<string, string>;
}

export interface EmailAdapter {
  readonly name: string;
  send(input: EmailMessage): Promise<{ messageId: string }>;
}

/** A 422 message about the recipient field; Resend quotes field names in backticks. */
const RESEND_RECIPIENT = /`to`|\bto\b field|recipient/i;

/** Resend's error body is {statusCode, message, name}; `name` is its machine code. */
function resendErrorName(body: string): string | null {
  const name = parseObject(body)?.name;
  return typeof name === "string" && /^[\w.:-]{1,64}$/.test(name) ? name : null;
}

function resendAdapter(): EmailAdapter {
  return {
    name: "resend",
    async send(input) {
      if (isPhoneAccountEmail(input.to)) throw new DeliveryError("invalid_recipient", "No email is linked to this phone account.", false);
      if (!env.emailProviderKey) {
        throw new DeliveryError("not_configured", "Email (RESEND_API_KEY) is not configured.", false);
      }
      const headers: Record<string, string> = {};
      const unsubscribe =
        input.unsubscribe !== undefined
          ? input.unsubscribe
          : input.unsubscribeUrl
            ? { url: input.unsubscribeUrl, oneClick: false }
            : null;
      if (unsubscribe) {
        // [FR-DLV-013] plus the in-body link. One-click unsubscribe is what
        // keeps a summary out of the spam folder for every other customer.
        headers["List-Unsubscribe"] = `<${unsubscribe.url}>`;
        if (unsubscribe.oneClick) headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
      }
      const res = await post("resend", "https://api.resend.com/emails", {
        headers: {
          authorization: `Bearer ${env.emailProviderKey}`,
          "content-type": "application/json",
          // Resend answers a repeat of the key (24 hours) with the original
          // send, which is what makes every retry below safe.
          "idempotency-key": input.idempotencyKey.slice(0, 256),
        },
        body: JSON.stringify({
          from: env.emailFrom,
          to: [input.to],
          subject: input.subject,
          html: input.html,
          text: input.text,
          headers,
          tags: Object.entries(input.tags ?? {}).map(([name, value]) => ({ name, value })),
        }),
      });
      if (!res.ok) {
        const { body, code, message } = await refusal("resend", res, resendErrorName);
        // The same key with a different payload is refused the same way until the key expires.
        if (code === "invalid_idempotent_request") throw new DeliveryError("send_failed", message, false);
        if (retryableStatus(res.status)) throw new DeliveryError("send_failed", message, true);
        // A synchronous rejection of the address itself, read from the
        // provider's words (which stay here). Only the `to` field: the code
        // suppresses the address, and a malformed `from` is our configuration.
        // Asynchronous bounces arrive on the webhook (POST /webhooks/email).
        if (res.status === 422 && RESEND_RECIPIENT.test(String(parseObject(body)?.message ?? ""))) {
          throw new DeliveryError("invalid_recipient", message, false);
        }
        if (res.status === 401 || res.status === 403) throw new DeliveryError("provider_rejected", message, false);
        throw new DeliveryError("send_failed", message, false);
      }
      const id = (await acceptedBody("resend", res))?.id;
      if (typeof id !== "string" || !id) throw unnamedMessage("resend", res.status, true);
      return { messageId: id };
    },
  };
}

function stubEmailAdapter(): EmailAdapter {
  return {
    name: "stub",
    async send(input) {
      // Logged without the body or the address: a summary contains customer names.
      console.log(`[email:stub] subject=${input.subject.slice(0, 60)}`);
      return { messageId: `stub_${input.idempotencyKey.slice(0, 24)}` };
    },
  };
}

export function emailConfigured(): boolean {
  return env.useStubProviders || !!env.emailProviderKey;
}

export function email(): EmailAdapter {
  return env.useStubProviders ? stubEmailAdapter() : resendAdapter();
}

// ---------------------------------------------------------------------------
// Provider webhooks. §13.3
// ---------------------------------------------------------------------------

/**
 * Resend's webhook signature (the Svix scheme). The signed content is
 * `${svix-id}.${svix-timestamp}.${raw body}`, HMAC-SHA256 keyed with the
 * base64-decoded secret after its `whsec_` prefix; the header carries one or
 * more space-separated `v1,<base64>` values (several during a secret rotation).
 * The timestamp must be within five minutes either way, or a captured request
 * would be valid forever.
 */
export function verifySvixSignature(input: {
  secret: string;
  id: string;
  timestamp: string;
  body: string;
  signature: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): boolean {
  const { secret, id, timestamp, body, signature } = input;
  if (!secret || !id || !timestamp || !signature) return false;
  if (!/^\d{1,12}$/.test(timestamp)) return false;
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - Number(timestamp)) > (input.toleranceSeconds ?? 300)) return false;
  const key = Buffer.from(secret.startsWith("whsec_") ? secret.slice(6) : secret, "base64");
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return signature
    .trim()
    .split(/\s+/)
    .some((part) => {
      const comma = part.indexOf(",");
      if (comma < 0) return false;
      return part.slice(0, comma) === "v1" && safeEqual(part.slice(comma + 1), expected);
    });
}

// ---------------------------------------------------------------------------
// WhatsApp. §13.4 — transactional only, from a verified business number, using
// pre-approved templates. Marketing content on this channel risks the business
// account itself, which is not recoverable on a useful timescale. [FR-DLV-023]
// Proactive summaries always use templates. Command replies below are limited
// to the customer-initiated service window.
// ---------------------------------------------------------------------------
export type WhatsappTemplate = "meeting_summary" | "meeting_summary_rich" | `meeting_summary_styled_${"points" | "personal"}_${1 | 2 | 3}` | "meeting_summary_styled_brief_1";

export interface WhatsappTemplateMessage {
  /** E.164. Never logged. [FR-DLV-024] */
  to: string;
  template: WhatsappTemplate;
  /** Uses the approved template translation for this message. */
  language?: Locale;
  /** Positional template variables, {{1}}…{{n}}. */
  variables: string[];
  /** Meeting ULID appended to the approved https://app.wiss.co.il/meetings/ prefix. */
  urlButtonSuffix?: string;
  idempotencyKey: string;
}

export interface WhatsappAdapter {
  readonly name: string;
  sendTemplate(input: WhatsappTemplateMessage): Promise<{ messageId: string }>;
}

/**
 * Template parameters may not carry newlines, tabs or runs of four spaces
 * (Meta rejects the whole message), and are capped in length.
 */
export function templateParam(value: string): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, " · ")
    .replace(/ {4,}/g, "   ")
    .trim()
    .slice(0, 900);
  return cleaned || "-";
}

/**
 * Graph error codes (error.code) as Meta documents them for the Cloud API.
 *
 * invalid_recipient only where Meta says the number itself cannot be reached.
 * The code is a claim shown to the owner ("the number isn't valid"), and on the
 * email side the same code suppresses the address (workers/deliver.ts,
 * notify.ts), so a refusal of our request must never read as one of the number.
 */
const META_RECIPIENT = new Set([
  131021, // the recipient is the sending number
  131026, // undeliverable: not on WhatsApp, an outdated client, or terms not accepted
  131030, // not on the test number's allowed list
]);
/** Our request, refused. 100 is Graph's generic "invalid parameter": it says nothing about the number. */
const META_REQUEST = new Set([
  100, // invalid parameter
  131008, // required parameter missing
  131009, // parameter value not valid
  131047, // re-engagement: outside the 24-hour window, which a template should never meet
  131051, // unsupported message type
]);
/** Throttling and outages that Meta reports with a 400: worth another attempt, like a 429 or a 5xx. */
const META_TRANSIENT = new Set([
  1, // unknown API error
  2, // service temporarily unavailable
  4, // application request limit
  80007, // business account rate limit
  130429, // Cloud API throughput
  131000, // something went wrong
  131016, // service unavailable
  131056, // pair rate limit: too many messages to this number
  131057, // account in maintenance mode
]);

function metaAdapter(): WhatsappAdapter {
  return {
    name: "meta",
    async sendTemplate(input) {
      const rich = input.template === "meeting_summary_rich";
      const styled = /^meeting_summary_styled_(points|personal|brief)_([123])$/.exec(input.template);
      if (styled && (!env.whatsappTemplateStylePrefix || (styled[1] === 'brief' && styled[2] !== '1') ||
        input.variables.length !== (styled[1] === 'brief' ? 1 : Number(styled[2]) + 1) ||
        !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(input.urlButtonSuffix ?? ''))) {
        throw new DeliveryError("not_configured", "Summary style template or meeting button is not configured correctly.", false);
      }
      if (rich && (!env.whatsappTemplateRichSummary || input.variables.length !== 8 ||
        !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(input.urlButtonSuffix ?? ""))) {
        throw new DeliveryError("not_configured", "Rich summary template or meeting button is not configured correctly.", false);
      }
      // No idempotency header: the Cloud API has none, and input.idempotencyKey
      // is not sent. Duplicates are held off on our side instead —
      // deliveries.idempotency_key is unique, so a summary reaches a number
      // through one row and one job. What that cannot cover is a retried
      // timeout after Meta had accepted the message; that is the price of
      // retrying timeouts, and the reason a malformed 2xx below is not retried.
      const res = await post("meta", `https://graph.facebook.com/${env.whatsappApiVersion}/${env.whatsappPhoneId}/messages`, {
        headers: {
          authorization: `Bearer ${env.whatsappToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: input.to.replace(/^\+/, ""),
          type: "template",
          template: {
            name: styled ? `${env.whatsappTemplateStylePrefix}_${styled[1]}_${styled[2]}` : rich ? env.whatsappTemplateRichSummary : env.whatsappTemplateSummary,
            language: { code: input.language ?? env.whatsappTemplateLanguage },
            components: [
              {
                type: "body",
                parameters: input.variables.map((text) => ({ type: "text", text: templateParam(text) })),
              },
              ...((rich || styled) ? [{
                type: "button", sub_type: "url", index: "0",
                parameters: [{ type: "text", text: input.urlButtonSuffix! }],
              }] : []),
            ],
          },
        }),
      });
      if (!res.ok) {
        const { code, message } = await refusal("meta", res);
        const graph = Number(code ?? 0);
        if (retryableStatus(res.status) || META_TRANSIENT.has(graph)) throw new DeliveryError("send_failed", message, true);
        if (META_RECIPIENT.has(graph)) throw new DeliveryError("invalid_recipient", message, false);
        if (graph >= 132000 && graph < 133000) throw new DeliveryError("template_rejected", message, false);
        if (res.status === 401 || res.status === 403 || META_REQUEST.has(graph)) {
          throw new DeliveryError("provider_rejected", message, false);
        }
        throw new DeliveryError("send_failed", message, false);
      }
      const messages = (await acceptedBody("meta", res))?.messages;
      const id = Array.isArray(messages) ? (messages[0] as { id?: unknown } | undefined)?.id : undefined;
      // Not retried: without an idempotency key, a resend of what Meta accepted is a second message.
      if (typeof id !== "string" || !id) throw unnamedMessage("meta", res.status, false);
      return { messageId: id };
    },
  };
}

/**
 * Twilio: a Content template (ContentSid + ContentVariables). The previous
 * version posted the variables as a free-text Body, which is exactly what
 * FR-DLV-023 forbids on this channel.
 */
function twilioAdapter(): WhatsappAdapter {
  return {
    name: "twilio",
    async sendTemplate(input) {
      if (input.template !== "meeting_summary") {
        throw new DeliveryError("not_configured", "Rich summary requires the approved Meta template.", false);
      }
      const variables = Object.fromEntries(input.variables.map((v, i) => [String(i + 1), templateParam(v)]));
      const res = await post(
        "twilio",
        `https://api.twilio.com/2010-04-01/Accounts/${env.twilioAccountSid}/Messages.json`,
        {
          headers: {
            authorization: `Basic ${Buffer.from(`${env.twilioAccountSid}:${env.twilioAuthToken}`).toString("base64")}`,
            "content-type": "application/x-www-form-urlencoded",
            "i-twilio-idempotency-token": input.idempotencyKey.slice(0, 64),
          },
          body: new URLSearchParams({
            From: env.twilioWhatsappFrom!,
            To: `whatsapp:${input.to}`,
            ContentSid: env.twilioContentSidSummary!,
            ContentVariables: JSON.stringify(variables),
          }),
        },
      );
      if (!res.ok) {
        // Twilio's error body is {code, message, more_info, status}.
        const { code, message } = await refusal("twilio", res);
        const twilio = Number(code ?? 0);
        if (retryableStatus(res.status)) throw new DeliveryError("send_failed", message, true);
        if (twilio === 21211 || twilio === 21614 || twilio === 63003) throw new DeliveryError("invalid_recipient", message, false);
        if (twilio === 63016 || twilio === 63005) throw new DeliveryError("template_rejected", message, false);
        if (res.status === 401 || res.status === 403) throw new DeliveryError("provider_rejected", message, false);
        throw new DeliveryError("send_failed", message, false);
      }
      const sid = (await acceptedBody("twilio", res))?.sid;
      // Not retried, as for Meta: a second request could be a second message.
      if (typeof sid !== "string" || !sid) throw unnamedMessage("twilio", res.status, false);
      return { messageId: sid };
    },
  };
}

function stubWhatsappAdapter(): WhatsappAdapter {
  return {
    name: "stub",
    async sendTemplate(input) {
      // The number is never logged. [FR-DLV-024]
      console.log(`[whatsapp:stub] template=${input.template} variables=${input.variables.length}`);
      return { messageId: `stub_${input.idempotencyKey.slice(0, 24)}` };
    },
  };
}

function notConfiguredWhatsapp(): WhatsappAdapter {
  return {
    name: "not_configured",
    async sendTemplate() {
      throw new DeliveryError(
        "not_configured",
        env.whatsappProvider === "twilio"
          ? "WhatsApp (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_WHATSAPP_FROM / TWILIO_CONTENT_SID_SUMMARY) is not configured."
          : "WhatsApp (WHATSAPP_PHONE_ID / WHATSAPP_TOKEN / WHATSAPP_TEMPLATE_SUMMARY) is not configured.",
        false,
      );
    },
  };
}

/** Whether a summary could actually go out on WhatsApp from this deployment. */
export function whatsappConfigured(): boolean {
  if (env.useStubProviders) return true;
  if (env.whatsappProvider === "twilio") {
    return !!(env.twilioAccountSid && env.twilioAuthToken && env.twilioWhatsappFrom && env.twilioContentSidSummary);
  }
  return !!(env.whatsappPhoneId && env.whatsappToken && env.whatsappTemplateSummary);
}

export function whatsapp(): WhatsappAdapter {
  if (env.useStubProviders) return stubWhatsappAdapter();
  if (!whatsappConfigured()) return notConfiguredWhatsapp();
  return env.whatsappProvider === "twilio" ? twilioAdapter() : metaAdapter();
}

/**
 * Inbound STOP and its Hebrew equivalents. [FR-DLV-022]
 *
 * One matcher for the whole system: the webhook uses optout.ts directly, and
 * this name stays for existing imports. Two lists would drift, and a missed
 * opt-out is a policy breach.
 */
export { isStopReply as isStopMessage } from "../optout";

/** Replies only to a verified incoming command inside Meta's customer-service
 * window. Proactive summaries continue to use the approved template path. */
export async function sendWhatsappReply(input: {to:string;text:string;inboundAt:Date}): Promise<{messageId:string}> {
  const age = Date.now() - input.inboundAt.getTime();
  if (!Number.isFinite(age) || age < -60_000 || age >= 24*60*60_000) throw new DeliveryError("reply_window_expired","Reply window expired",false);
  if (env.whatsappProvider !== "meta" || !env.whatsappPhoneId || !env.whatsappToken) throw new DeliveryError("not_configured","WhatsApp replies unavailable",false);
  const res = await post("meta", `https://graph.facebook.com/${env.whatsappApiVersion}/${env.whatsappPhoneId}/messages`, {
    headers:{authorization:`Bearer ${env.whatsappToken}`,"content-type":"application/json"},
    body:JSON.stringify({messaging_product:"whatsapp",to:input.to.replace(/^\+/,""),type:"text",text:{body:input.text.slice(0,4000),preview_url:false}}),
  });
  if (!res.ok) throw new DeliveryError("reply_failed",`WhatsApp reply refused (${res.status})`,false);
  const messages = (await acceptedBody("meta",res))?.messages;
  const id = Array.isArray(messages) ? (messages[0] as {id?:unknown})?.id : null;
  if (typeof id !== "string" || !id) throw unnamedMessage("meta",res.status,false);
  return {messageId:id};
}
