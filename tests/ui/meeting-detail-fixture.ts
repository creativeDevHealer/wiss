import type { DetailPayload } from "../../src/components/meetings/detail";

export function meetingFixture(mode = "video"): DetailPayload {
  const names = ["Maya Cohen", "Daniel Levy", "Tamar Bar", "Amit Shalev"];
  const lines = [
    "Let's review the onboarding release and agree on the next steps.",
    "The new welcome screen is ready. We have simplified the calendar connection flow.",
    "Can we test the connection with both Google and Microsoft accounts?",
    "Yes. I will run those checks and share the results with the team.",
    "The first-run experience should make the meeting language clear before joining.",
    "I will update the labels and send the final designs for review.",
    "We also need to verify keyboard navigation on the transcript and player.",
    "I can include that in the accessibility checks. The playback controls are ready.",
    "Let's keep the release limited to the pilot group until those checks pass.",
    "Agreed. We can review the pilot feedback at our next meeting.",
    "Who will send the release checklist?",
    "I will send the checklist after the design review.",
  ];
  return {
    session: {
      id: "meeting-ui-test", workspace_id: "workspace-test", owner_user_id: "owner-test",
      title: "Product sync / Onboarding release", source: "bot", platform: "meet", language: "en",
      status: mode === "failed" ? "failed" : "ready", failure_code: mode === "failed" ? "internal_error" : null,
      scheduled_at: null, started_at: "2026-09-23T09:00:00Z", created_at: "2026-09-23T09:00:00Z",
      duration_seconds: 30, has_video: mode === "video" || mode === "viewer", summary_stale: false,
      diarized: true, folder_id: null, tags: ["product", "weekly-sync"], can_write: mode !== "viewer",
    },
    participants: names.map((name, i) => ({ id: `p${i}`, display_name: name, email: null,
      is_organiser: i === 0, speaker_label: `S${i}`, user_id: i === 0 ? "owner-test" : null })),
    summary: {
      id: "summary-test", version: 1, template: "general", length: "standard", overview: "The team reviewed the onboarding release, including calendar connections, language selection, and recording playback. The release will stay with the pilot group until integration and accessibility checks are complete.",
      overview_citations: ["u0", "u8"],
      key_points: [
        { text: "The welcome screen and simplified calendar connection flow are ready for testing.", citations: ["u1"] },
        { text: "Google and Microsoft calendar connections will both be included in the checks.", citations: ["u2", "u3"] },
        { text: "The team will review pilot feedback before expanding the release.", citations: ["u9"] },
      ],
      decisions: [{ text: "Keep the release limited to the pilot group until the checks pass.", citations: ["u8"] }],
      open_questions: [], sections: {}, generated_at: "2026-09-23T09:01:00Z", edited_at: null, adopted_at: null,
    },
    summary_versions: [], summary_run: null,
    actions: [{ id: "action-test", text: "Test Google and Microsoft calendar connections", owner_participant_id: "p3",
      owner_confidence: 1, due_date: null, status: "open", source_utterance_id: "u3", created_by: null, prompt_version: "test" }],
    utterance_count: lines.length,
    utterances: lines.map((text, i) => ({ id: `u${i}`, seq: i, speaker_label: `S${i % 4}`, participant_id: `p${i % 4}`,
      start_ms: i * 2400, end_ms: i * 2400 + 2100, text, confidence: 0.98, edited_at: null })),
    media_url: mode === "none" || mode === "failed" ? null : "/sample.mp4",
    media_kind: mode === "video" || mode === "viewer" ? "video" : "audio", can_download: mode !== "none" && mode !== "failed",
  };
}
