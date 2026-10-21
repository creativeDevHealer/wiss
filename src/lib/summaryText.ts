/** Plain-text topic labels, shared by the meeting page and email. Never HTML/Markdown. */
export function summaryTextLines(text: string): { label: string | null; body: string }[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const match = /^([^:\n]{2,64}):(?:\s+|$)(.*)$/.exec(line);
    if (!match || !/\p{L}/u.test(match[1]) || /[<>]/.test(match[1])) {
      return { label: null, body: line };
    }
    return { label: match[1], body: match[2] };
  });
}
