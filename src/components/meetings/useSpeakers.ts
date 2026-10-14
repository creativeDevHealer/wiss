"use client";

import { useMemo } from "react";
import { useT } from "@/lib/i18n/client";
import { useStore } from "@/lib/store";
import { SPEAKER_COLOURS, speakerLookup, type WsParticipant, type WsUtterance } from "./detail";
import { anonymousNumber, nameKey } from "./transcriptBlocks";

/** The bucket for lines with no speaker at all. */
export const UNATTRIBUTED = "unattributed";

export interface Speaker {
  /** One key per voice: the participant id, a label, or UNATTRIBUTED. */
  key: string;
  name: string;
  color: string;
  /** The reader's own voice — shown by their name, marked "(me)". */
  self: boolean;
  /** Set when the voice is a participant, who can be renamed. */
  participant?: WsParticipant;
}

/**
 * Who said a line, the same way in the transcript and in the insights: the
 * participant it is matched to, or else the recogniser's label — "S2" read as
 * "Speaker 2", never shown raw. A voice not yet matched keeps one colour of
 * its own, in order of first appearance. The reader's own voice is the
 * participant matched to their account or, in the live preview where nobody
 * is matched yet, the label that is their name.
 */
export function useSpeakers(participants: WsParticipant[], utterances: WsUtterance[]) {
  const t = useT();
  const { user, signedIn } = useStore();
  return useMemo(() => {
    const lookup = speakerLookup(participants);
    const me = signedIn ? nameKey(user.displayName) : "";
    const colours = new Map<string, string>();
    for (const u of utterances) {
      if (u.speakerLabel && !colours.has(u.speakerLabel) && !lookup(u)) {
        colours.set(u.speakerLabel, SPEAKER_COLOURS[(participants.length + colours.size) % SPEAKER_COLOURS.length]);
      }
    }
    const cache = new Map<string, Speaker>();
    return (u: Pick<WsUtterance, "participantId" | "speakerLabel">): Speaker => {
      const p = lookup(u);
      const label = u.speakerLabel;
      const key = p?.id ?? (label ? `label:${label}` : UNATTRIBUTED);
      const known = cache.get(key);
      if (known) return known;
      const n = anonymousNumber(label);
      const speaker: Speaker = {
        key,
        name: p?.displayName ?? (n ? t("cap.liveAssistant.transcript.speaker", { n }) : label) ?? t("mtg.common.speaker"),
        color: p?.color ?? (label ? colours.get(label) : undefined) ?? "var(--muted)",
        self: p ? signedIn && !!p.userId && p.userId === user.id : !!me && !!label && nameKey(label) === me,
        participant: p,
      };
      cache.set(key, speaker);
      return speaker;
    };
  }, [participants, utterances, signedIn, user.id, user.displayName, t]);
}
