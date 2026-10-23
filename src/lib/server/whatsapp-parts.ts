import type { WhatsappPartsState, WhatsappSummaryPart } from './whatsapp-summary-message';

/** One queue invocation sends at most one part. Persisting its result and
 * enqueueing the next invocation must be atomic in checkpoint(). */
export async function sendWhatsappPart(input: {
  state: WhatsappPartsState;
  expectedIndex: number;
  send: (part: WhatsappSummaryPart, index: number) => Promise<string>;
  checkpoint: (state: WhatsappPartsState, nextIndex: number | null) => Promise<void>;
  complete: (messageId: string) => Promise<void>;
}) {
  const { state } = input;
  const index = state.sentIds.length;
  if (index >= state.messages.length) {
    if (!state.sentIds.length) throw new Error('Empty WhatsApp delivery snapshot');
    await input.complete(state.sentIds.at(-1)!);
    return { completed: true };
  }
  if (input.expectedIndex < index) return { skipped: 'part_already_sent' };
  if (input.expectedIndex > index) throw new Error('WhatsApp continuation ahead of checkpoint');
  const messageId = await input.send(state.messages[index], index);
  const next = { ...state, sentIds: [...state.sentIds, messageId] };
  const done = next.sentIds.length === next.messages.length;
  await input.checkpoint(next, done ? null : index + 1);
  if (done) await input.complete(messageId);
  return { part: index + 1, parts: next.messages.length };
}
