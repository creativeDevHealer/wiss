import type { WhatsappTemplateMessage } from "./adapters/delivery";

/** Keep the rendered template below 1,024 characters, including fixed headings.
 * Line breaks and bullets belong to the approved template, not its parameters.
 */
export function whatsappExcerpt(value: string, limit: number): string {
  const text = value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > limit * .65 ? cut.slice(0, space) : cut}…`;
}

/** A topic block may contain a heading and many bullets. A WhatsApp bullet
 * gets one complete source point, never the flattened block of all its notes.
 * Details remain available through the private meeting button.
 */
export function compactWhatsappPoints(points: string[]): string[] {
  return [...new Set(points.map(value => {
    const lines = value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const hasHeading = lines.length > 1 && /[:：]$/.test(lines[0]);
    const heading = hasHeading ? lines[0].replace(/[:：]$/, "").split(" / ").at(-1)!.trim() : "";
    const body = (lines[hasHeading ? 1 : 0] ?? "").replace(/^[•●▪*-]\s*/, "");
    const sentence = body.match(/^.*?[.!?](?:\s|$)/u)?.[0].trim() || body;
    return whatsappExcerpt(heading ? `${heading}: ${sentence}` : sentence, 100);
  }).filter(Boolean))].slice(0, 3);
}

/** The five-field legacy template cannot contain parameter line breaks. Keep
 * its preview short even if the rich template is temporarily unavailable.
 */
export function legacyWhatsappHighlights(points: string[]): string {
  return compactWhatsappPoints(points).map((point, i) => `${i + 1}) ${point}`).join(" · ") || "הסיכום המלא זמין בקישור.";
}

export function richWhatsappSummary(input: {
  to: string; recipientName: string; title: string; participants: string[];
  keyPoints: string[]; overview: string; actionCount: number;
  sessionId: string; idempotencyKey: string;
}): WhatsappTemplateMessage {
  const points = compactWhatsappPoints(input.keyPoints);
  return {
    to: input.to, template: "meeting_summary_rich", language: "he",
    variables: [
      whatsappExcerpt(input.recipientName || "לך", 25),
      whatsappExcerpt(input.title || "פגישה", 60),
      whatsappExcerpt(input.participants.join(", ") || "שמות המשתתפים לא זוהו", 60),
      ...Array.from({ length: 3 }, (_, i) => whatsappExcerpt(points[i] || "יתר הפרטים בסיכום המלא.", 100)),
      whatsappExcerpt(input.overview || "הסיכום המלא זמין בעמוד הפגישה.", 180),
      String(Math.max(0, Math.trunc(input.actionCount))),
    ],
    urlButtonSuffix: input.sessionId,
    idempotencyKey: input.idempotencyKey,
  };
}

/** Use a matching approved template for 0–3 points, without filler bullets. */
export function compactWhatsappSummary(input: {
  to: string; title: string; keyPoints: string[]; actionCount: number;
  sessionId: string; idempotencyKey: string;
}): WhatsappTemplateMessage {
  const points = [...new Set(compactWhatsappPoints(input.keyPoints).map(p => whatsappExcerpt(p, 80)))];
  return {
    to: input.to, template: "meeting_summary_compact", language: "he",
    variables: [whatsappExcerpt(input.title || "פגישה", 55), ...points,
      String(Number.isFinite(input.actionCount) ? Math.max(0, Math.trunc(input.actionCount)) : 0)],
    urlButtonSuffix: input.sessionId, idempotencyKey: input.idempotencyKey,
  };
}
