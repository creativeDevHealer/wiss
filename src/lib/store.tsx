"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  defaultState,
  NAV_WIDTH_DEFAULT,
  NAV_WIDTH_MAX,
  NAV_WIDTH_MIN,
  RAIL_WIDTH_DEFAULT,
  RAIL_WIDTH_MAX,
  RAIL_WIDTH_MIN,
  type AppState,
  type DeliveryPrefs,
  type JoinMode,
  type MeetingSettings,
  type RecipientMode,
  type Theme,
} from "./app-state";
import type { AppUser, AssistantProfile, IntegrationKind } from "./types";
import { canStore } from "./consent";
import { usePathname } from "next/navigation";
import { entryTheme } from "./entry-theme";
import { toE164 } from "./phone";

export {
  NAV_WIDTH_DEFAULT,
  NAV_WIDTH_MAX,
  NAV_WIDTH_MIN,
  RAIL_WIDTH_DEFAULT,
  RAIL_WIDTH_MAX,
  RAIL_WIDTH_MIN,
};
export type { DeliveryPrefs, JoinMode, MeetingSettings, RecipientMode, Theme };

/**
 * Client state, backed by the API.
 *
 * What this replaces is worth stating, because the shape looks similar and the
 * guarantees do not. The prototype held the entire application in one
 * `localStorage` blob and pushed it to a single shared server row: there was one
 * user, no authorization, and "saving" meant overwriting everyone's state.
 *
 * Here the store is a **cache of server-owned data**, not the data itself.
 * Reads come from `/api/v1`, writes go to the endpoint that owns that field and
 * the response is what lands in state. The optimistic update exists so a
 * checkbox feels instant, and it is reconciled — or reverted — by the server's
 * answer. Nothing is persisted client-side except the two layout widths, which
 * are genuinely a per-browser preference.
 */

export const API = "/api/v1";

/** What onboarding collects, and completeOnboarding sends as one write. */
export interface OnboardingAnswers {
  displayName: string;
  role: string | null;
  recipients: RecipientMode;
  joinMode: JoinMode;
  companyDoes?: string;
  plan?: AppUser["plan"];
  /** "How did you hear about us" (FR-ONB-012). Null when skipped. */
  attribution?: string | null;
}

interface Ctx extends AppState {
  /** True once the first `/me` has resolved, whether or not anyone is signed in. */
  ready: boolean;
  /**
   * The first sessions read has finished (successfully or not). `ready` flips
   * as soon as /me lands so onboarding is never held behind dashboard data;
   * views that show a meetings list wait for this instead, so an account with
   * meetings never flashes "no meetings yet".
   */
  sessionsLoaded: boolean;
  signedIn: boolean;
  /** Non-null when the last write failed; surfaces cannot silently drop an error. */
  error: string | null;
  set: <K extends keyof AppState>(key: K, value: AppState[K]) => void;
  patchUser: (patch: Partial<AppUser>) => Promise<void>;
  patchMeetingSettings: (patch: Partial<MeetingSettings>) => Promise<void>;
  patchDelivery: (patch: Partial<DeliveryPrefs>) => Promise<void>;
  patchAssistant: (patch: Partial<AssistantProfile>) => Promise<void>;
  toggleNotification: (channel: "email" | "inApp", key: string) => Promise<void>;
  connectIntegration: (kind: IntegrationKind) => Promise<void>;
  disconnectIntegration: (kind: IntegrationKind) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  refresh: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  /** True when the server holds more sessions than are loaded (NFR-021). */
  hasMoreSessions: boolean;
  /** Appends the next page of sessions, by cursor. */
  loadMoreSessions: () => Promise<void>;
  /** Whether the bot joins one calendar meeting (FR-CAP-003). */
  setJoinIntent: (eventId: string, join: boolean) => Promise<void>;
  signOut: () => Promise<void>;
  /** Records the guided tour as seen — on the server, not just in this tab. */
  completeTour: () => Promise<void>;
  /** Records onboarding as finished, with its answers, in one server write. */
  completeOnboarding: (answers: OnboardingAnswers) => Promise<void>;
  clearError: () => void;
}

const StoreContext = createContext<Ctx | null>(null);
/** Only the layout widths persist locally; everything else belongs to the server. */
const LAYOUT_KEY = "wiss.layout.v2";

/**
 * One fetch wrapper, so every call in the app handles an RFC 9457 problem the
 * same way. A non-2xx returns the `code` from the body, which the caller can
 * localise — never a raw provider or database message.
 */
export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly meta: Record<string, unknown>;
  constructor(status: number, code: string, detail: string, meta: Record<string, unknown> = {}) {
    super(detail);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.meta = meta;
  }
}

export async function api<T = unknown>(
  path: string,
  options: RequestInit & { json?: unknown } = {},
): Promise<T> {
  const { json, ...rest } = options;
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("content-type", "application/json");

  const res = await fetch(`${API}${path}`, {
    ...rest,
    headers,
    body: json !== undefined ? JSON.stringify(json) : rest.body,
    // Cookies carry the session; without this a cross-origin deploy silently
    // sends anonymous requests.
    credentials: "same-origin",
    cache: "no-store",
  });

  if (res.status === 204) return undefined as T;

  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }

  if (!res.ok) {
    const problem = (body ?? {}) as { code?: string; detail?: string; meta?: Record<string, unknown> };
    // §20: the account has a second factor and this session has not used it.
    // Every screen's data comes through here, so this one place sends them all
    // — a Google sign-in included — to the code step. The login form and the
    // code step itself handle it on their own.
    if (
      res.status === 401 &&
      problem.code === "mfa_required" &&
      typeof window !== "undefined" &&
      !/^\/(mfa|login)(\/|$)/.test(window.location.pathname)
    ) {
      window.location.assign(
        `/mfa?next=${encodeURIComponent(window.location.pathname + window.location.search)}`,
      );
    }
    throw new ApiError(
      res.status,
      problem.code ?? "internal_error",
      problem.detail ?? `Request failed (${res.status})`,
      problem.meta ?? {},
    );
  }
  return body as T;
}

// ---------------------------------------------------------------------------
// Mapping the API's snake_case onto the client's existing shape.
//
// The wire format is snake_case to match the database (§16.1). The components
// were written against camelCase, so the translation happens here, once, rather
// than in forty call sites.
// ---------------------------------------------------------------------------
interface MePayload {
  user: {
    id: string;
    email: string;
    display_name: string;
    avatar_path: string | null;
    ui_locale: string;
    theme: Theme;
    role_tag: string | null;
    onboarding_done: boolean;
    tour_done: boolean;
  };
  workspace: { id: string; name: string; plan_code: string; role: string } | null;
  preferences: Record<string, unknown> | null;
  integrations: { kind: string; connected: boolean; external_account: string | null }[];
}

function mapMe(payload: MePayload, prior: AppState): Partial<AppState> {
  const prefs = (payload.preferences ?? {}) as Record<string, unknown>;
  const notificationPrefs = (prefs.notification_prefs ?? {}) as {
    email?: Record<string, boolean>;
    inApp?: Record<string, boolean>;
  };

  const integrations = { ...defaultState.integrations };
  for (const row of payload.integrations ?? []) {
    if (row.kind in integrations) {
      integrations[row.kind as IntegrationKind] = {
        kind: row.kind as IntegrationKind,
        connected: row.connected,
        account: row.external_account ?? undefined,
      };
    }
  }

  return {
    theme: payload.user.theme ?? "light",
    user: {
      ...prior.user,
      id: payload.user.id,
      displayName: payload.user.display_name,
      email: payload.user.email,
      avatarUrl: payload.user.avatar_path,
      role: payload.user.role_tag,
      plan: (payload.workspace?.plan_code ?? "trial") as AppUser["plan"],
    },
    onboardingDone: payload.user.onboarding_done,
    tourDone: payload.user.tour_done,
    integrations,
    meetingSettings: {
      autoTranscribe: (prefs.auto_transcribe as boolean) ?? true,
      autoSummarise: (prefs.auto_summarise as boolean) ?? true,
      speakerId: (prefs.speaker_id as boolean) ?? true,
      language: (prefs.language as MeetingSettings["language"]) ?? "he",
      joinMode: (prefs.join_mode as JoinMode) ?? "all",
      recipients: (prefs.recipients as RecipientMode) ?? "owner_only",
    },
    delivery: {
      email: (prefs.deliver_email as boolean) ?? true,
      whatsapp: (prefs.deliver_whatsapp as boolean) ?? false,
      // Never the number and never a mask: the server does not return the
      // phone (it is encrypted, FR-DLV-024), and a mask kept here used to be
      // sent back as the phone the next time preferences were saved.
      phone: "",
    },
    notifications: {
      email: { ...defaultState.notifications.email, ...(notificationPrefs.email ?? {}) },
      inApp: { ...defaultState.notifications.inApp, ...(notificationPrefs.inApp ?? {}) },
    },
    navWidth: (prefs.nav_width as number) ?? prior.navWidth,
    railWidth: (prefs.rail_width as number) ?? prior.railWidth,
  };
}

interface SessionRow {
  id: string;
  title: string;
  source: string;
  platform: string | null;
  language: string;
  status: string;
  failure_code: string | null;
  saving_recording?: boolean;
  started_at: string | null;
  created_at: string;
  duration_seconds: number | null;
  has_video: boolean;
  summary_preview?: string | null;
  folder_id?: string | null;
  tags?: string[];
  is_favorite?: boolean;
  comment_count?: number;
  can_manage?: boolean;
  can_share?: boolean;
}

function mapSession(row: SessionRow): AppState["sessions"][number] {
  return {
    id: row.id,
    title: row.title,
    source: row.source as AppState["sessions"][number]["source"],
    platform: row.platform as AppState["sessions"][number]["platform"],
    language: row.language as AppState["sessions"][number]["language"],
    status: row.status as AppState["sessions"][number]["status"],
    failureCode: row.failure_code ?? undefined,
    savingRecording: !!row.saving_recording,
    startedAt: row.started_at ?? row.created_at,
    durationSeconds: row.duration_seconds ?? 0,
    hasVideo: row.has_video,
    folderId: row.folder_id ?? null,
    tags: row.tags ?? [],
    favorite: !!row.is_favorite,
    commentCount: row.comment_count ?? 0,
    canManage: !!row.can_manage,
    canShare: !!row.can_share,
    // The list endpoint deliberately does not ship transcripts or summaries;
    // the workspace fetches them per session. §16.2
    participants: [],
    utterances: [],
    summary: null,
    actionItems: [],
  };
}

/** The shape GET /assistant/profile returns. */
interface AssistantPayload {
  profile: {
    meeting_type: string | null;
    business_context: string | null;
    context_is_draft: boolean | null;
    objective: string | null;
    objective_is_draft: boolean | null;
    style: string | null;
    max_suggestions_per_5min: number | null;
  } | null;
  // The server sends both spellings (filename/bytes and name/size); either
  // alone is enough. A new upload once rendered blank because the two sides
  // each expected the other's.
  documents: { id: string; filename?: string; name?: string; bytes?: number | null; size?: number | null }[];
}

function mapAssistant(p: AssistantPayload, prior: AppState): Pick<AppState, "assistant" | "kbFiles"> {
  const a = p.profile;
  return {
    assistant: a
      ? {
          meetingType: a.meeting_type ?? prior.assistant.meetingType,
          businessContext: a.business_context ?? "",
          contextIsDraft: !!a.context_is_draft,
          objective: a.objective ?? "",
          objectiveIsDraft: !!a.objective_is_draft,
          style: a.style ?? prior.assistant.style,
          maxSuggestionsPer5Min: a.max_suggestions_per_5min ?? prior.assistant.maxSuggestionsPer5Min,
        }
      : prior.assistant,
    kbFiles: p.documents.map((d) => ({
      id: d.id,
      name: d.name ?? d.filename ?? "",
      size: Number(d.size ?? d.bytes ?? 0),
    })),
  };
}

/**
 * Server-side session search for the list page: title *and* transcript text,
 * over every session the caller can read (§16.2), not just the loaded page.
 */
export async function searchSessions(
  params: Record<string, string>,
): Promise<{ sessions: AppState["sessions"]; nextCursor: string | null }> {
  const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== "")).toString();
  const page = await api<{ data: SessionRow[]; next_cursor: string | null }>(`/sessions?${qs}`);
  return { sessions: page.data.map(mapSession), nextCursor: page.next_cursor };
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? "/";
  const [state, setState] = useState<AppState>(defaultState);
  const [ready, setReady] = useState(false);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Where the next page of sessions starts; null once the server has no more.
  const [sessionsCursor, setSessionsCursor] = useState<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const report = useCallback((err: unknown) => {
    const code = err instanceof ApiError ? err.code : "internal_error";
    setError(code);
    return code;
  }, []);

  const loadSessions = useCallback(async () => {
    const [sessions, quota, calendar, notifications, assistant] = await Promise.all([
      api<{ data: SessionRow[]; next_cursor: string | null }>("/sessions?limit=50").catch(() => ({
        data: [] as SessionRow[],
        next_cursor: null,
      })),
      api<{ entitled_seconds: number; consumed_seconds: number }>("/billing/quota").catch(() => null),
      api<{ data: { id: string; title: string | null; starts_at: string; platform: string | null; join_intent: boolean }[] }>(
        "/calendar/events",
      ).catch(() => ({ data: [] })),
      api<{ data: { id: string; kind: string; title: string; body: string; created_at: string; read_at: string | null }[] }>(
        "/notifications?limit=30",
      ).catch(() => ({ data: [] })),
      // The assistant screen reads this state. It was only ever written, so the
      // profile and the knowledge-base list reset on every reload.
      api<AssistantPayload>("/assistant/profile").catch(() => null),
    ]);

    setSessionsCursor(sessions.next_cursor);
    setState((s) => ({
      ...s,
      ...(assistant ? mapAssistant(assistant, s) : {}),
      sessions: sessions.data.map(mapSession),
      // Quota is seconds on the wire and hours on screen: the plans are quoted
      // in hours, so showing anything else would need a second unit in the copy.
      quotaUsed: quota ? Math.round(quota.consumed_seconds / 360) / 10 : s.quotaUsed,
      quotaTotal: quota ? Math.round(quota.entitled_seconds / 3600) : s.quotaTotal,
      calendarEvents: calendar.data.map((e) => ({
        id: e.id,
        title: e.title ?? "",
        startsAt: e.starts_at,
        platform: (e.platform ?? "other") as AppState["calendarEvents"][number]["platform"],
        joinIntent: e.join_intent,
      })),
      notificationFeed: notifications.data.map((n) => ({
        id: n.id,
        kind: n.kind as AppState["notificationFeed"][number]["kind"],
        title: n.title,
        body: n.body,
        at: n.created_at,
        read: n.read_at !== null,
      })),
    }));
  }, []);

  const refresh = useCallback(async () => {
    try {
      // All five first-paint requests at once. /me used to go first and the
      // other four waited on it, though none needs its answer and each one
      // authenticates on its own — two full stages where one will do. The name
      // and onboarding can proceed as soon as /me lands. Dashboard data must
      // never keep an authenticated visitor behind the onboarding skeleton.
      const me = api<MePayload>("/me").then((payload) => {
        setSignedIn(true);
        setState((s) => ({ ...s, ...mapMe(payload, s), hydrated: true }));
        setReady(true);
      });
      await Promise.all([me, loadSessions().finally(() => setSessionsLoaded(true))]);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        // Not signed in is a normal state, not an error: the public pages and
        // the auth screens render through this path.
        setSignedIn(false);
        setState((s) => ({ ...s, hydrated: true }));
      } else {
        report(err);
        setState((s) => ({ ...s, hydrated: true }));
      }
    } finally {
      setReady(true);
    }
  }, [loadSessions, report]);

  useEffect(() => {
    // Layout widths are read before the first paint so the shell does not jump.
    try {
      const raw = window.localStorage.getItem(LAYOUT_KEY);
      if (raw) {
        const layout = JSON.parse(raw) as { navWidth?: number; railWidth?: number };
        setState((s) => ({
          ...s,
          navWidth: layout.navWidth ?? s.navWidth,
          railWidth: layout.railWidth ?? s.railWidth,
        }));
      }
    } catch {
      /* private mode; defaults are fine */
    }
    void refresh();
  }, [refresh]);

  useEffect(() => {
    // NFR-044: preference storage is written only after consent (lib/consent.ts).
    if (!canStore("preferences")) return;
    try {
      window.localStorage.setItem(
        LAYOUT_KEY,
        JSON.stringify({ navWidth: state.navWidth, railWidth: state.railWidth }),
      );
    } catch {
      /* ignore */
    }
  }, [state.navWidth, state.railWidth]);

  useLayoutEffect(() => {
    // Reapply on client navigation and before paint, even after /me loads a
    // saved dark/system preference. Do not overwrite the account preference.
    const entryPalette = entryTheme(pathname);
    if (entryPalette) {
      document.documentElement.setAttribute("data-theme", entryPalette);
      return;
    }
    // Keep the pre-paint preference until the account has loaded.
    if (!state.hydrated) return;
    const root = document.documentElement;
    if (state.theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", state.theme);
    // Read by the pre-paint script in app/layout.tsx, so a dark theme does not
    // flash light on every load. It read a key nothing wrote any more.
    try {
      // NFR-044: only with consent; without it the theme still applies once the account loads.
      if (canStore("preferences")) window.localStorage.setItem("wiss.theme", state.theme);
    } catch {
      /* private mode; the theme still applies once the account loads */
    }
  }, [state.theme, state.hydrated, pathname]);

  /**
   * Optimistic write. Applies `patch` immediately, calls the server, and
   * reverts to the snapshot if the call fails — so a rejected change never
   * lingers on screen looking saved.
   */
  const write = useCallback(
    async (patch: Partial<AppState>, send: () => Promise<unknown>) => {
      const snapshot = stateRef.current;
      setState((s) => ({ ...s, ...patch }));
      setError(null);
      try {
        await send();
      } catch (err) {
        setState(snapshot);
        report(err);
      }
    },
    [report],
  );

  const set = useCallback(
    <K extends keyof AppState>(key: K, value: AppState[K]) => {
      setState((s) => ({ ...s, [key]: value }));
      // Local state, plus the one server-owned field that is a plain toggle
      // (theme). Nav/rail widths are local; the session cache is refreshed, not
      // uploaded. tourDone and onboardingDone are server-owned and go through
      // completeTour / completeOnboarding — written here, they stayed in this
      // tab, and every new sign-in replayed the tour and onboarding.
      if (key === "theme") {
        void api("/profile", { method: "PATCH", json: { theme: value } }).catch(report);
      }
    },
    [report],
  );

  const value = useMemo<Ctx>(
    () => ({
      ...state,
      ready,
      sessionsLoaded,
      signedIn,
      error,
      set,

      completeTour: () =>
        write({ tourDone: true }, () => api("/tour", { method: "POST", json: {} })),

      // The answers the server records alongside onboarding_done_at. The
      // assistant profile is deliberately not sent: the page writes it with
      // patchAssistant, and sending company_does here too would race it for
      // business_context and its draft flag.
      completeOnboarding: (a) =>
        write(
          {
            onboardingDone: true,
            user: {
              ...state.user,
              displayName: a.displayName,
              role: a.role,
              ...(a.companyDoes !== undefined ? { companyDoes: a.companyDoes } : {}),
              ...(a.plan ? { plan: a.plan } : {}),
            },
            meetingSettings: {
              ...state.meetingSettings,
              joinMode: a.joinMode,
              recipients: a.recipients,
            },
          },
          () =>
            api("/onboarding", {
              method: "POST",
              json: {
                display_name: a.displayName,
                ...(a.role ? { role_tag: a.role } : {}),
                // Sent explicitly: the endpoint writes recipients on every call
                // and defaults an absent value to owner_only.
                recipients: a.recipients,
                join_mode: a.joinMode,
                ...(a.attribution ? { attribution: a.attribution } : {}),
              },
            }),
        ),
      clearError: () => setError(null),
      refresh,
      refreshSessions: loadSessions,

      // NFR-021: the list stopped at the first 50 sessions. Pages are appended
      // by cursor, never offset — the list mutates while someone pages it.
      // FR-CAP-003: cancelling the bot for one meeting, or restoring it, from
      // the calendar widget. The endpoints existed; nothing called them.
      setJoinIntent: (eventId, join) =>
        write(
          {
            calendarEvents: state.calendarEvents.map((e) =>
              e.id === eventId ? { ...e, joinIntent: join } : e,
            ),
          },
          () => api(`/calendar/events/${eventId}/${join ? "join" : "skip"}`, { method: "POST", json: {} }),
        ),

      hasMoreSessions: sessionsCursor !== null,
      loadMoreSessions: async () => {
        if (!sessionsCursor) return;
        const page = await api<{ data: SessionRow[]; next_cursor: string | null }>(
          `/sessions?limit=50&cursor=${encodeURIComponent(sessionsCursor)}`,
        );
        setSessionsCursor(page.next_cursor);
        setState((s) => {
          const seen = new Set(s.sessions.map((x) => x.id));
          return {
            ...s,
            sessions: [...s.sessions, ...page.data.map(mapSession).filter((x) => !seen.has(x.id))],
          };
        });
      },

      patchUser: (patch) =>
        write({ user: { ...state.user, ...patch } }, () =>
          api("/profile", {
            method: "PATCH",
            json: {
              ...(patch.displayName !== undefined ? { display_name: patch.displayName } : {}),
              ...(patch.role !== undefined ? { role_tag: patch.role } : {}),
            },
          }),
        ),

      patchMeetingSettings: (patch) =>
        write({ meetingSettings: { ...state.meetingSettings, ...patch } }, () =>
          api("/preferences", {
            method: "PATCH",
            json: {
              ...(patch.autoTranscribe !== undefined ? { auto_transcribe: patch.autoTranscribe } : {}),
              ...(patch.autoSummarise !== undefined ? { auto_summarise: patch.autoSummarise } : {}),
              ...(patch.speakerId !== undefined ? { speaker_id: patch.speakerId } : {}),
              ...(patch.language !== undefined ? { language: patch.language } : {}),
              ...(patch.joinMode !== undefined ? { join_mode: patch.joinMode } : {}),
              ...(patch.recipients !== undefined ? { recipients: patch.recipients } : {}),
            },
          }),
        ),

      patchDelivery: (patch) =>
        write({ delivery: { ...state.delivery, ...patch, phone: "" } }, () =>
          api("/preferences", {
            method: "PATCH",
            json: {
              ...(patch.email !== undefined ? { deliver_email: patch.email } : {}),
              // WhatsApp needs the number alongside the switch: the server
              // records consent with evidence and refuses the switch without a
              // valid E.164 number. §13.4 The number is normalised as the
              // server does (lib/phone.ts), and only a number actually typed
              // is sent — never the stored state, which is never the number.
              // The opt-in form (components/delivery/WhatsAppOptIn) is the
              // primary path; this one stays for callers that pass a phone.
              // A newly typed number is refused (422 consent_required) unless
              // the caller also sends whatsapp_consent: true from a real tick.
              ...(patch.whatsapp !== undefined
                ? {
                    deliver_whatsapp: patch.whatsapp,
                    ...(patch.whatsapp && patch.phone
                      ? { phone_e164: toE164(patch.phone) ?? patch.phone.trim() }
                      : {}),
                  }
                : {}),
            },
          }),
        ),

      patchAssistant: (patch) =>
        write({ assistant: { ...state.assistant, ...patch } }, () =>
          api("/assistant/profile", {
            method: "PUT",
            json: {
              ...(patch.meetingType !== undefined ? { meeting_type: patch.meetingType } : {}),
              ...(patch.businessContext !== undefined
                ? { business_context: patch.businessContext }
                : {}),
              ...(patch.objective !== undefined ? { objective: patch.objective } : {}),
              ...(patch.style !== undefined ? { style: patch.style } : {}),
              ...(patch.maxSuggestionsPer5Min !== undefined
                ? { max_suggestions_per_5min: patch.maxSuggestionsPer5Min }
                : {}),
              // Editing a drafted field is itself the confirmation. [FR-RTA-014]
              ...(patch.contextIsDraft === false || patch.objectiveIsDraft === false
                ? { confirm: true }
                : {}),
            },
          }),
        ),

      toggleNotification: (channel, key) => {
        const next = {
          ...state.notifications,
          [channel]: {
            ...state.notifications[channel],
            [key]: !state.notifications[channel][key],
          },
        };
        return write({ notifications: next }, () =>
          api("/preferences", { method: "PATCH", json: { notification_prefs: next } }),
        );
      },

      connectIntegration: async (kind) => {
        try {
          // Real OAuth: the server mints the authorize URL with a stored state,
          // and the provider redirects back to the callback. There is no local
          // "connected" flag to flip.
          const { authorize_url } = await api<{ authorize_url: string }>(
            `/integrations/${kind}/connect`,
            { method: "POST" },
          );
          window.location.href = authorize_url;
        } catch (err) {
          report(err);
        }
      },

      disconnectIntegration: (kind) =>
        write(
          { integrations: { ...state.integrations, [kind]: { kind, connected: false } } },
          () => api(`/integrations/${kind}`, { method: "DELETE" }),
        ),

      markAllNotificationsRead: () =>
        write(
          { notificationFeed: state.notificationFeed.map((n) => ({ ...n, read: true })) },
          () => api("/notifications/read", { method: "POST", json: {} }),
        ),

      signOut: async () => {
        await api("/auth/logout", { method: "POST", json: {} }).catch(() => {});
        setSignedIn(false);
        setState({ ...defaultState, hydrated: true });
        window.location.href = "/login";
      },
    }),
    [state, ready, sessionsLoaded, signedIn, error, sessionsCursor, set, write, refresh, loadSessions, report],
  );

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore() {
  const ctx = useContext(StoreContext);
  if (!ctx) throw new Error("useStore must be used inside <StoreProvider>");
  return ctx;
}
