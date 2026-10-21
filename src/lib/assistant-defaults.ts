/** Used only when the user has not supplied confirmed instructions. */
export const DEFAULT_ASSISTANT_OBJECTIVE =
  "Help me understand the conversation, answer questions clearly, clarify missing information, " +
  "and identify decisions, responsibilities and next steps. Adapt to the actual meeting; " +
  "do not assume it is a sales call. Use only the conversation and supplied reference material, " +
  "and state uncertainty rather than inventing facts or commitments.";

export function assistantObjective(instructions: string | null | undefined): string {
  return instructions?.trim() || DEFAULT_ASSISTANT_OBJECTIVE;
}
