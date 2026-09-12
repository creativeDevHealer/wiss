import "server-only";
import { AlignmentType, Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";

/**
 * DOCX export. FR-MTG-004, NFR-005.
 *
 * Hebrew is right-to-left, and Word needs to be told twice: each paragraph is
 * marked bidirectional (so it lays out from the right edge) and each Hebrew run
 * rightToLeft (so a Latin product name inside it stays in reading order). The
 * timestamps are left-to-right runs on purpose — "12:04" reversed is a
 * different time.
 *
 * Every export carries the same content: the summary's four parts and its
 * template sections, the action items with owner and due date, and the
 * transcript under the speakers' real names (FR-ASR-013).
 */

export interface ExportBlock {
  text: string;
  person?: string;
}

export interface ExportContent {
  title: string;
  startedAt: Date | null;
  language: string;
  durationSeconds?: number | null;
  participants?: string[];
  summary: {
    overview: string;
    key_points: ExportBlock[];
    decisions: ExportBlock[];
    open_questions: ExportBlock[];
    sections?: Record<string, ExportBlock[]>;
  } | null;
  actions?: { text: string; owner: string | null; due_date: string | null; status: string }[];
  utterances: { speaker?: string | null; speaker_label?: string | null; start_ms: number; end_ms?: number; text: string }[];
}

/** Every heading an export prints, in both interface languages. */
export const EXPORT_LABELS = {
  he: {
    overview: "סקירה",
    keyPoints: "נקודות מפתח",
    decisions: "החלטות",
    open: "שאלות פתוחות",
    actions: "משימות",
    transcript: "תמלול",
    participants: "משתתפים",
    duration: "משך",
    owner: "אחראי",
    noOwner: "ללא אחראי",
    due: "עד",
    done: "הושלמה",
    dismissed: "לא רלוונטית",
    unknownSpeaker: "דובר",
  },
  en: {
    overview: "Overview",
    keyPoints: "Key points",
    decisions: "Decisions",
    open: "Open questions",
    actions: "Action items",
    transcript: "Transcript",
    participants: "Participants",
    duration: "Duration",
    owner: "Owner",
    noOwner: "No owner",
    due: "Due",
    done: "Done",
    dismissed: "Dismissed",
    unknownSpeaker: "Speaker",
  },
} as const;

/** Template section headings. FR-SUM-005 */
export const SECTION_LABELS: Record<"he" | "en", Record<string, string>> = {
  he: {
    objections: "התנגדויות",
    next_steps: "הצעדים הבאים",
    strengths: "חוזקות",
    concerns: "חששות",
    follow_up_questions: "שאלות להמשך",
    feedback: "משוב",
    commitments: "התחייבויות",
    per_person: "עדכון לפי משתתף",
    blockers: "חסמים",
    issue: "הבעיה",
    resolution: "הפתרון",
    follow_ups: "המשך טיפול",
  },
  en: {
    objections: "Objections",
    next_steps: "Next steps",
    strengths: "Strengths",
    concerns: "Concerns",
    follow_up_questions: "Follow-up questions",
    feedback: "Feedback",
    commitments: "Commitments",
    per_person: "Updates by person",
    blockers: "Blockers",
    issue: "Issue",
    resolution: "Resolution",
    follow_ups: "Follow-ups",
  },
};

export function exportLang(language: string): "he" | "en" {
  return language === "he" ? "he" : "en";
}

export function sectionLabel(language: string, key: string): string {
  return SECTION_LABELS[exportLang(language)][key] ?? key.replace(/_/g, " ");
}

/** "owner · due 2026-09-15 · done" in the export's language. */
export function actionMeta(language: string, a: NonNullable<ExportContent["actions"]>[number]): string {
  const L = EXPORT_LABELS[exportLang(language)];
  return [
    a.owner ? `${L.owner}: ${a.owner}` : L.noOwner,
    a.due_date ? `${L.due} ${a.due_date}` : null,
    a.status === "done" ? L.done : a.status === "dismissed" ? L.dismissed : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

type Heading = (typeof HeadingLevel)[keyof typeof HeadingLevel];

export async function renderDocx(c: ExportContent, clock: (ms: number) => string): Promise<Buffer> {
  const rtl = c.language === "he";
  const align = rtl ? AlignmentType.RIGHT : AlignmentType.LEFT;
  const L = EXPORT_LABELS[exportLang(c.language)];

  const para = (text: string, opts: { heading?: Heading; bullet?: boolean; muted?: boolean } = {}) =>
    new Paragraph({
      bidirectional: rtl,
      alignment: align,
      heading: opts.heading,
      bullet: opts.bullet ? { level: 0 } : undefined,
      children: [new TextRun({ text, rightToLeft: rtl, color: opts.muted ? "666666" : undefined })],
    });

  const children: Paragraph[] = [para(c.title || "—", { heading: HeadingLevel.TITLE })];
  if (c.startedAt) {
    children.push(
      new Paragraph({
        bidirectional: rtl,
        alignment: align,
        children: [new TextRun({ text: c.startedAt.toISOString().slice(0, 16).replace("T", " "), color: "666666" })],
      }),
    );
  }
  if (c.participants?.length) {
    children.push(para(`${L.participants}: ${c.participants.join(", ")}`, { muted: true }));
  }

  if (c.summary) {
    children.push(para(L.overview, { heading: HeadingLevel.HEADING_1 }), para(c.summary.overview));
    const sections: [string, ExportBlock[]][] = [
      [L.keyPoints, c.summary.key_points ?? []],
      [L.decisions, c.summary.decisions ?? []],
      [L.open, c.summary.open_questions ?? []],
      ...Object.entries(c.summary.sections ?? {}).map(
        ([key, items]) => [sectionLabel(c.language, key), items] as [string, ExportBlock[]],
      ),
    ];
    for (const [label, items] of sections) {
      if (!items.length) continue;
      children.push(para(label, { heading: HeadingLevel.HEADING_2 }));
      for (const item of items) children.push(para(item.person ? `${item.person}: ${item.text}` : item.text, { bullet: true }));
    }
  }

  if (c.actions?.length) {
    children.push(para(L.actions, { heading: HeadingLevel.HEADING_1 }));
    for (const a of c.actions) {
      children.push(
        new Paragraph({
          bidirectional: rtl,
          alignment: align,
          bullet: { level: 0 },
          children: [
            new TextRun({ text: a.text, rightToLeft: rtl }),
            new TextRun({ text: `  (${actionMeta(c.language, a)})`, rightToLeft: rtl, color: "666666" }),
          ],
        }),
      );
    }
  }

  children.push(para(L.transcript, { heading: HeadingLevel.HEADING_1 }));
  for (const u of c.utterances) {
    children.push(
      new Paragraph({
        bidirectional: rtl,
        alignment: align,
        spacing: { after: 120 },
        children: [
          new TextRun({ text: `[${clock(u.start_ms)}] `, color: "666666" }),
          new TextRun({ text: `${u.speaker ?? u.speaker_label ?? L.unknownSpeaker}: `, bold: true, rightToLeft: rtl }),
          new TextRun({ text: u.text, rightToLeft: rtl }),
        ],
      }),
    );
  }

  const doc = new Document({ title: c.title, sections: [{ properties: {}, children }] });
  return Packer.toBuffer(doc);
}
