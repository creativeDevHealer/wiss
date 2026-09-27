/**
 * Meeting links. FR-CAP-001, FR-CAP-010, FR-INT-016, FR-INT-017, §8.1, §8.2
 *
 * One place that answers "is this a meeting we can join, and which one?" — for
 * a pasted link, for a calendar event's conferencing metadata, location and
 * description, and for the bot provider, which wants the platform's own meeting
 * id rather than a URL.
 *
 * Hostnames are matched exactly (or as a true subdomain). The previous check
 * tested `host + path` against a pattern, so `https://evil.com/meet.google.com/x`
 * classified as Meet. A link is only a Zoom link if Zoom serves it.
 *
 * No `server-only`: the join dialog validates with the same rules the server
 * enforces, so the two cannot disagree about what is a meeting link.
 */

export type MeetingPlatform = "zoom" | "meet" | "teams";

export interface MeetingTarget {
  platform: MeetingPlatform;
  /** The platform's meeting id: a Meet code, a Zoom number, a Teams number or thread id. */
  nativeId: string;
  passcode: string | null;
  /** The link as given (unwrapped from any redirector). */
  meetingUrl: string;
  /** Teams on teams.live.com or a government cloud; null for teams.microsoft.com. */
  baseHost: string | null;
}

export type ParsedMeeting =
  | { ok: true; target: MeetingTarget }
  | { ok: false; code: "invalid_join_url" | "platform_unsupported" };

function isDomainOrSub(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

/** The platform a hostname belongs to, or null. Exact hosts only. */
export function platformOfHost(hostname: string): MeetingPlatform | null {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "meet.google.com") return "meet";
  if (isDomainOrSub(host, "zoom.us") || isDomainOrSub(host, "zoom.com") || isDomainOrSub(host, "zoomgov.com")) {
    return "zoom";
  }
  if (
    host === "teams.microsoft.com" ||
    host === "teams.live.com" ||
    host === "teams.cloud.microsoft" ||
    isDomainOrSub(host, "teams.microsoft.us")
  ) {
    return "teams";
  }
  return null;
}

function parseHttpUrl(raw: string): URL | null {
  let url: URL;
  const text = raw.trim();
  // A link pasted without its scheme ("teams.microsoft.com/l/…") is still a
  // link: a hostname, then a path or nothing. Anything else stays invalid.
  const bare = !text.includes("://") && /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/|$)/i.test(text);
  try {
    url = new URL(bare ? `https://${text}` : text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // `https://meet.google.com@evil.com/` parses with host evil.com, so it is
  // already refused by the host check; credentials in a meeting link are never
  // legitimate either way.
  if (url.username || url.password) return null;
  return url;
}

/** Link wrappers that hide the real meeting URL: Outlook Safe Links, Google's redirector. */
function unwrap(url: URL): URL {
  const host = url.hostname.toLowerCase();
  let inner: string | null = null;
  if (host.endsWith("safelinks.protection.outlook.com")) inner = url.searchParams.get("url");
  else if ((host === "www.google.com" || host === "google.com") && url.pathname === "/url") {
    inner = url.searchParams.get("q") ?? url.searchParams.get("url");
  }
  if (!inner) return url;
  return parseHttpUrl(inner) ?? url;
}

function decodeRepeatedly(value: string): string {
  let current = value;
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return current;
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

/**
 * Teams can carry the meeting somewhere other than the path: the web client
 * puts it in the hash (…/_#/l/meetup-join/…, …/v2/?meetingjoin=true#/l/meetup-join/…)
 * and the launcher page in its url parameter
 * (…/dl/launcher/launcher.html?url=/_#/l/meetup-join/…). Those are rewritten to
 * the plain join link on the same host, which is what the bot provider joins.
 */
function teamsJoinLink(url: URL): URL {
  if (url.pathname.startsWith("/l/meetup-join/") || /^\/(?:v2\/)?meet\/\d/.test(url.pathname)) return url;
  for (const carrier of [url.hash, url.searchParams.get("url") ?? ""]) {
    const at = carrier.search(/\/(?:l\/meetup-join|meet)\//);
    if (at === -1) continue;
    try {
      return new URL(carrier.slice(at), `https://${url.hostname}`);
    } catch {
      // Not a path after all; try the next carrier.
    }
  }
  return url;
}

/** The platform of a join URL, or null when it is not a supported meeting host. */
export function detectPlatform(joinUrl: string): MeetingPlatform | null {
  const url = parseHttpUrl(joinUrl);
  return url ? platformOfHost(unwrap(url).hostname) : null;
}

/**
 * Classifies a link and extracts what the bot provider needs. A supported host
 * with a path that names no meeting (a Zoom vanity page, a Meet landing page)
 * is `invalid_join_url`; an unsupported host is `platform_unsupported`.
 */
export function parseMeetingUrl(raw: string): ParsedMeeting {
  const parsed = parseHttpUrl(raw);
  if (!parsed) return { ok: false, code: "invalid_join_url" };
  const url = unwrap(parsed);
  const platform = platformOfHost(url.hostname);
  if (!platform) return { ok: false, code: "platform_unsupported" };
  const host = url.hostname.toLowerCase();

  if (platform === "meet") {
    const m = url.pathname.match(/^\/([a-z]{3})-?([a-z]{4})-?([a-z]{3})\/?$/i);
    if (!m) return { ok: false, code: "invalid_join_url" };
    return {
      ok: true,
      target: {
        platform,
        nativeId: `${m[1]}-${m[2]}-${m[3]}`.toLowerCase(),
        passcode: null,
        meetingUrl: url.toString(),
        baseHost: null,
      },
    };
  }

  if (platform === "zoom") {
    // /j/123, /w/123, /s/123, /wc/join/123, /wc/123/join — the numeric id is the meeting.
    const m =
      url.pathname.match(/^\/(?:j|w|s|wc\/join)\/(\d{9,12})(?:\/|$)/) ??
      url.pathname.match(/^\/wc\/(\d{9,12})(?:\/|$)/);
    if (!m) return { ok: false, code: "invalid_join_url" };
    return {
      ok: true,
      target: {
        platform,
        nativeId: m[1],
        passcode: url.searchParams.get("pwd") || null,
        meetingUrl: url.toString(),
        baseHost: null,
      },
    };
  }

  // Teams: the newer numeric form carries its passcode in `p`; the older form
  // names the meeting by thread id, and the provider settles host and passcode
  // from the full URL.
  return parseTeams(teamsJoinLink(url), host);
}

function parseTeams(url: URL, host: string): ParsedMeeting {
  const platform = "teams" as const;
  const numeric = url.pathname.match(/^\/(?:v2\/)?meet\/(\d{10,15})(?:\/|$)/);
  if (numeric) {
    return {
      ok: true,
      target: {
        platform,
        nativeId: numeric[1],
        passcode: url.searchParams.get("p") || null,
        meetingUrl: url.toString(),
        baseHost: host === "teams.microsoft.com" ? null : host,
      },
    };
  }
  const thread = url.pathname.match(/\/l\/meetup-join\/([^/]+)/);
  if (thread) {
    const id = decodeRepeatedly(thread[1]);
    // A channel meeting shares its channel's thread; the message id after it
    // is what names this meeting.
    const channel = /^19:[^@\s]+@thread\.tacv2$/i.test(id) ? url.pathname.match(/\/l\/meetup-join\/[^/]+\/(\d+)/)?.[1] : null;
    if (!/^19:meeting_[^@\s]+@thread\.v2$/i.test(id) && !channel) return { ok: false, code: "invalid_join_url" };
    return {
      ok: true,
      target: {
        platform,
        nativeId: channel ? `${id}/${channel}` : id,
        passcode: null,
        meetingUrl: url.toString(),
        baseHost: host === "teams.microsoft.com" ? null : host,
      },
    };
  }
  return { ok: false, code: "invalid_join_url" };
}

/** `{platform}:{native id}` — one meeting, however many calendars list it. */
export function meetingKey(target: MeetingTarget): string {
  return `${target.platform}:${target.nativeId}`;
}

/**
 * The meeting key of a stored link, or null when it names no joinable meeting.
 * Sessions keep the link, not the key, and the same meeting arrives as many
 * texts (a passcode, a regional Zoom host, a Safe Links wrapper).
 */
export function meetingKeyOfUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = parseMeetingUrl(raw);
  return parsed.ok ? meetingKey(parsed.target) : null;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`\\]+/gi;

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/gi, "&")
    .replace(/&#58;/g, ":")
    .replace(/&#x3a;/gi, ":")
    .replace(/&#47;/g, "/")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">");
}

/**
 * Every joinable meeting link in free text, in order of appearance. §8.1: a
 * large share of real invitations paste the link into the body, often as HTML.
 */
export function findMeetingLinks(text: string | null | undefined): MeetingTarget[] {
  if (!text) return [];
  const found: MeetingTarget[] = [];
  const seen = new Set<string>();
  for (const match of decodeEntities(text).matchAll(URL_IN_TEXT)) {
    const candidate = match[0].replace(/[.,;:!?)\]}>]+$/, "");
    const parsed = parseMeetingUrl(candidate);
    if (!parsed.ok) continue;
    const key = meetingKey(parsed.target);
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(parsed.target);
  }
  return found;
}

/** The first joinable link across several sources, checked in the order given. */
export function firstMeetingLink(...sources: (string | null | undefined)[]): MeetingTarget | null {
  for (const source of sources) {
    const [first] = findMeetingLinks(source);
    if (first) return first;
  }
  return null;
}
