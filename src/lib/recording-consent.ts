import { DEFAULT_LOCALE, type Locale } from "./i18n/config";
import { translate } from "./i18n/translate";

/**
 * The first-use recording consent. FR-CAP-041
 *
 * Before the first bot, recording or upload, the account holder affirmatively
 * accepts responsibility for obtaining the consent of everyone recorded. The
 * server records when and which version (users.recording_consent_*), and every
 * capture path refuses with `consent_required` until it has.
 *
 * The version is bumped when the wording changes materially; an acceptance of
 * an older version is asked for again. Shared by client and server so the text
 * accepted is the text shown. The wording lives in the capture dictionary
 * (cap.consent) in Hebrew and English — the same undertaking in each language,
 * so one version covers both (C22).
 */
export const RECORDING_CONSENT_VERSION = "2026-09-v1";

export interface RecordingConsentText {
  title: string;
  body: string;
  points: string[];
  checkbox: string;
  accept: string;
}

/** The consent wording in an interface language. */
export function recordingConsentText(locale: Locale = DEFAULT_LOCALE): RecordingConsentText {
  const t = (key: string) => translate(locale, `cap.consent.${key}`);
  return {
    title: t("title"),
    body: t("body"),
    points: [t("points.bot"), t("points.local"), t("points.control")],
    checkbox: t("checkbox"),
    accept: t("accept"),
  };
}

/** The Hebrew wording, for existing imports. */
export const RECORDING_CONSENT_TEXT: RecordingConsentText = recordingConsentText("he");

/** A timestamp alone does not accept changed recording terms. */
export function hasCurrentRecordingConsent(acceptedAt: unknown, version: unknown): boolean {
  return acceptedAt != null && version === RECORDING_CONSENT_VERSION;
}
