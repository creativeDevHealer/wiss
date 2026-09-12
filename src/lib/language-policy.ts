/**
 * The transcription language policy. FR-ASR-004
 *
 * The benchmark states one policy on its settings screen and the opposite in its
 * FAQ. The requirement is that it is stated honestly and *identically*
 * everywhere it appears — the settings screen, the FAQ and the dispatch dialog
 * — so every surface imports this constant rather than writing its own.
 *
 * The position itself (§5.1): each meeting is transcribed in one language;
 * English loanwords inside Hebrew speech are kept in Latin script (FR-ASR-003);
 * sustained Hebrew/English code-switching is not supported.
 */
export const LANGUAGE_POLICY = {
  he:
    "כל פגישה מתומללת בשפה אחת — עברית או אנגלית. מילים ושמות באנגלית בתוך דיבור בעברית " +
    "(שמות מוצרים, מונחים מקצועיים) נשמרים באותיות לטיניות. מעבר ממושך בין עברית לאנגלית " +
    "באותה פגישה אינו נתמך.",
  en:
    "Each meeting is transcribed in one language — Hebrew or English. English words and names " +
    "inside Hebrew speech (product names, technical terms) are kept in Latin script. Sustained " +
    "switching between Hebrew and English within one meeting is not supported.",
} as const;

export type PolicyLocale = keyof typeof LANGUAGE_POLICY;
