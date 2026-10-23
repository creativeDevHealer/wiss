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

/** Preserve every source point. Long points are split at word boundaries,
 * never clipped. One approved template carries at most three short fields. */
export function fullWhatsappPoints(points: string[]): string[] {
  return points.flatMap(value => {
    let rest = value.replace(/[\r\n\t]+/g, ' · ').replace(/\s+/g, ' ').trim();
    const chunks: string[] = [];
    while (rest.length > 230) {
      const space = rest.lastIndexOf(' ', 230);
      let cut = space > 120 ? space : 230;
      if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    if (rest) chunks.push(rest);
    return chunks;
  });
}

export interface WhatsappSummaryPart {
  template: WhatsappTemplateMessage['template'];
  variables: string[];
  urlButtonSuffix: string;
}
export interface WhatsappPartsState {
  messages: WhatsappSummaryPart[];
  sentIds: string[];
}

export function styledWhatsappSummary(input: {
  title: string; keyPoints: string[]; sessionId: string;
  style: import('../whatsapp-summary-style').WhatsappSummaryStyle;
}): WhatsappSummaryPart[] {
  const title = whatsappExcerpt(input.title || 'פגישה', 80);
  if (input.style === 'brief') return [{template:'meeting_summary_styled_brief_1',variables:[title],urlButtonSuffix:input.sessionId}];
  const points = fullWhatsappPoints(input.keyPoints);
  if (!points.length) points.push('הסיכום המלא זמין בעמוד הפגישה.');
  const total = Math.ceil(points.length / 3);
  return Array.from({length:total},(_,i)=>{
    const page=points.slice(i*3,i*3+3);
    return {
      template:`meeting_summary_styled_${input.style}_${page.length}` as WhatsappSummaryPart['template'],
      variables:[total>1 ? `${title} (${i+1}/${total})` : title,...page],
      urlButtonSuffix:input.sessionId,
    };
  });
}
