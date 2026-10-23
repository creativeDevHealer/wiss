export const WHATSAPP_SUMMARY_STYLES = ["points", "brief", "personal"] as const;
export type WhatsappSummaryStyle = (typeof WHATSAPP_SUMMARY_STYLES)[number];
export function whatsappSummaryStyle(value: unknown): WhatsappSummaryStyle {
  return WHATSAPP_SUMMARY_STYLES.includes(value as WhatsappSummaryStyle) ? value as WhatsappSummaryStyle : "points";
}
export const SUMMARY_STYLE_COPY = {
  he: {
    title: "סגנון הסיכום בוואטסאפ", description: "בחרו איך הסיכום ייראה. סיכומים ארוכים יישלחו בהמשכים.",
    points: "נקודות מרכזיות", brief: "קצר ונקי", personal: "אישי וטבעי",
    pointsDesc: "כל נקודות הסיכום, ברשימה נוחה לקריאה.", briefDesc: "הודעה קצרה עם קישור לכל פרטי הפגישה.", personalDesc: "פתיח אישי וכל נקודות הסיכום.",
    footer: "התמלול, הסיכום וההקלטה מחכים לך בקישור.", button: "פתיחת עמוד הפגישה",
    exampleTitle: "תכנון ההשקה", examplePoint: "ההשקה נקבעה ליום חמישי.", examplePoint2: "דף הנחיתה יעודכן לפני העלייה לאוויר.",
    personalIntro: "סיימת לדבר, אנחנו דאגנו לסיכום 💜", briefIntro: "✨ סיכום הפגישה שלך מוכן", pointsIntro: "✨ סיכום הפגישה",
    pending: "הפורמטים החדשים ממתינים לאישור WhatsApp. הבחירה נשמרת ותופעל לאחר האישור.",
  },
  en: {
    title: "WhatsApp summary style", description: "Choose how summaries look. Long summaries arrive in parts.",
    points: "Key points", brief: "Short and simple", personal: "Warm and personal",
    pointsDesc: "Every summary point in an easy-to-read list.", briefDesc: "A short notification linking to the full meeting.", personalDesc: "A personal opening and every summary point.",
    footer: "The transcript, summary and recording are waiting at the link.", button: "Open meeting page",
    exampleTitle: "Launch planning", examplePoint: "The launch is scheduled for Thursday.", examplePoint2: "The landing page will be updated before launch.",
    personalIntro: "You talked, we took care of the summary 💜", briefIntro: "✨ Your meeting summary is ready", pointsIntro: "✨ Meeting summary",
    pending: "The new formats are awaiting WhatsApp approval. Your choice is saved and will apply once approved.",
  },
};
