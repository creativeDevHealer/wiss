import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DraftStore,
  DRAFT_MAX_AGE_MS,
  EMPTY_GUEST_ANSWERS,
  ONBOARDING_DRAFT_KEY,
  draftToServer,
  parseDraft,
  serializeDraft,
  type DraftStorage,
  type GuestDraft,
} from "../../src/lib/onboarding-draft";
import { GUEST_STEPS, MEMBER_STEPS, ONBOARDING_TRIAL_STEP, memberStepForGuestIndex } from "../../src/lib/onboarding-steps";

/** A sessionStorage stand-in that can be told to fail the way browsers do. */
function fakeStorage(fail: { set?: boolean; get?: boolean; setAfter?: number } = {}) {
  const map = new Map<string, string>();
  let sets = 0;
  const storage: DraftStorage = {
    getItem(k) {
      if (fail.get) throw new Error("SecurityError");
      return map.has(k) ? map.get(k)! : null;
    },
    setItem(k, v) {
      sets++;
      if (fail.set || (fail.setAfter !== undefined && sets > fail.setAfter)) throw new Error("QuotaExceededError");
      map.set(k, v);
    },
    removeItem(k) {
      map.delete(k);
    },
  };
  return { storage, map };
}

const draftAt = (step: number, patch: Partial<GuestDraft["answers"]> = {}, savedAt = Date.now()): GuestDraft => ({
  step,
  answers: { ...EMPTY_GUEST_ANSWERS, display_name: "Dana", role_key: "sales", ...patch },
  savedAt,
});

describe("guest draft: refresh and round trips", () => {
  it("a reload (a new store over the same sessionStorage) resumes at the same step with the same answers", () => {
    const { storage } = fakeStorage();
    new DraftStore(storage).write(draftAt(4, { connect_intent: "google_calendar", company_description: "סטודיו" }));
    const reloaded = new DraftStore(storage).read();
    assert.equal(reloaded?.step, 4);
    assert.equal(reloaded?.answers.display_name, "Dana");
    assert.equal(reloaded?.answers.connect_intent, "google_calendar");
    assert.equal(reloaded?.answers.company_description, "סטודיו");
  });

  it("clear removes it from storage and memory", () => {
    const { storage, map } = fakeStorage();
    const store = new DraftStore(storage);
    store.write(draftAt(2));
    store.clear();
    assert.equal(store.read(), null);
    assert.equal(map.has(ONBOARDING_DRAFT_KEY), false);
  });
});

describe("guest draft: sessionStorage failure never loses the visitor's answers silently", () => {
  it("storage that refuses writes from the start: kept in memory, reported as not persistent", () => {
    const { storage } = fakeStorage({ set: true });
    const store = new DraftStore(storage);
    assert.equal(store.persistent, false);
    store.write(draftAt(3));
    assert.equal(store.read()?.step, 3, "the same page keeps the answers");
    // A reload is a new store: nothing survived, which the page had warned about.
    assert.equal(new DraftStore(storage).read(), null);
  });

  it("storage that starts failing mid-flow (quota) falls back to memory with the latest answers", () => {
    const { storage } = fakeStorage({ setAfter: 3 }); // probe set + 2 writes succeed
    const store = new DraftStore(storage);
    store.write(draftAt(1));
    store.write(draftAt(2));
    store.write(draftAt(5, { display_name: "Later" }));
    assert.equal(store.persistent, false);
    assert.equal(store.read()?.step, 5);
    assert.equal(store.read()?.answers.display_name, "Later");
  });

  it("a throwing read accessor degrades to memory instead of crashing", () => {
    const { storage } = fakeStorage({ get: true });
    const store = new DraftStore(storage);
    store.write(draftAt(6));
    assert.equal(store.read()?.step, 6);
    assert.equal(store.persistent, false);
  });

  it("no storage at all (server render, blocked accessor) works on memory", () => {
    const store = new DraftStore(null);
    assert.equal(store.persistent, false);
    store.write(draftAt(1));
    assert.equal(store.read()?.step, 1);
  });
});

describe("guest draft: hostile and stale input", () => {
  it("drops unknown keys — never a phone, a plan, a trial or a registered flag", () => {
    const raw = JSON.stringify({
      v: 1,
      step: 2,
      savedAt: Date.now(),
      answers: {
        display_name: "Dana",
        phone_e164: "+972501234567",
        plan_choice: "trial",
        registered: true,
        trial_used: true,
        whatsapp_saved: true,
      },
    });
    const d = parseDraft(raw)!;
    const keys = Object.keys(d.answers);
    for (const k of ["phone_e164", "plan_choice", "registered", "trial_used", "whatsapp_saved"]) {
      assert.ok(!keys.includes(k), `${k} must never be kept`);
    }
    const reserialised = serializeDraft(d);
    assert.ok(!/972501234567|plan_choice|registered|trial_used/.test(reserialised));
  });

  it("clamps oversized text and ignores values outside the closed sets", () => {
    const d = parseDraft(
      JSON.stringify({
        v: 1,
        step: 999,
        savedAt: Date.now(),
        answers: { display_name: "x".repeat(500), recipients: "everyone_on_earth", join_mode: "sometimes", connect_intent: "webex" },
      }),
    )!;
    assert.equal(d.answers.display_name.length, 120);
    assert.equal(d.answers.recipients, EMPTY_GUEST_ANSWERS.recipients);
    assert.equal(d.answers.join_mode, EMPTY_GUEST_ANSWERS.join_mode);
    assert.equal(d.answers.connect_intent, "");
    assert.equal(d.step, GUEST_STEPS.length - 1, "step clamped into range");
  });

  it("a malformed, unversioned, expired or future-dated draft reads as none", () => {
    const now = Date.now();
    assert.equal(parseDraft("{not json"), null);
    assert.equal(parseDraft(JSON.stringify({ step: 1, answers: {}, savedAt: now })), null);
    assert.equal(parseDraft(JSON.stringify({ v: 1, step: 1, answers: {}, savedAt: now - DRAFT_MAX_AGE_MS - 1 }), now), null);
    assert.equal(parseDraft(JSON.stringify({ v: 1, step: 1, answers: {}, savedAt: now + 5 * 60_000 }), now), null);
  });
});

describe("guest draft: adoption onto the new account", () => {
  it("a draft at the sign-up step resumes the account at the paywall", () => {
    const s = draftToServer(draftAt(GUEST_STEPS.indexOf("signup")));
    assert.equal(s.step, ONBOARDING_TRIAL_STEP);
    assert.equal(MEMBER_STEPS[s.step - 1], "trial");
  });

  it("an earlier draft resumes at the same question on the account", () => {
    for (let i = 0; i < GUEST_STEPS.indexOf("signup"); i++) {
      assert.equal(MEMBER_STEPS[memberStepForGuestIndex(i) - 1], GUEST_STEPS[i]);
    }
  });

  it("marks the answers as a guest's, with WhatsApp still to verify — and claims nothing else", () => {
    const s = draftToServer(draftAt(7, { deliver_whatsapp: true, connect_intent: "microsoft" }));
    assert.equal(s.answers.from_guest, true);
    assert.equal(s.answers.whatsapp_saved, false);
    assert.equal(s.answers.deliver_whatsapp, true);
    assert.equal(s.answers.connect_intent, "microsoft");
    for (const k of ["plan_choice", "trial", "registered", "onboarding_done", "phone_e164"]) {
      assert.ok(!(k in s.answers), `${k} is never sent from a draft`);
    }
  });
});
