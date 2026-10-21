import type { WhatsappTemplateMessage } from "./adapters/delivery";

/** Keep the rendered template below 1,024 characters, including fixed headings.
 * Line breaks and bullets belong to the approved template, not its parameters.
 */
function excerpt(value: string, limit: number): string {
  const text = value.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return `${space > limit * .65 ? cut.slice(0, space) : cut}…`;
}

export function richWhatsappSummary(input: {
  to: string; recipientName: string; title: string; participants: string[];
  keyPoints: string[]; overview: string; actionCount: number;
  sessionId: string; idempotencyKey: string;
}): WhatsappTemplateMessage {
  return {
    to: input.to, template: "meeting_summary_rich", language: "he",
    variables: [
      excerpt(input.recipientName || "לך", 25),
      excerpt(input.title || "פגישה", 60),
      excerpt(input.participants.join(", ") || "שמות המשתתפים לא זוהו", 60),
      ...Array.from({ length: 3 }, (_, i) => excerpt(input.keyPoints[i] || "לא תועדה נקודה נוספת.", 80)),
      excerpt(input.overview || input.keyPoints.join(" ") || "הסיכום המלא זמין בעמוד הפגישה.", 280),
      String(Math.max(0, Math.trunc(input.actionCount))),
    ],
    urlButtonSuffix: input.sessionId,
    idempotencyKey: input.idempotencyKey,
  };
}
