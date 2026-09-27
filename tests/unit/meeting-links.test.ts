import assert from "node:assert/strict";
import { test } from "node:test";
import { detectPlatform, meetingKey, meetingKeyOfUrl, parseMeetingUrl } from "../../src/lib/server/meetingLinks";

const THREAD = "19%3ameeting_NmQ4YjM1ZTEtY2Q3ZC00%40thread.v2";
const CONTEXT = "%7b%22Tid%22%3a%2272f988bf%22%2c%22Oid%22%3a%22a1b2%22%7d";
const PLAIN = `https://teams.microsoft.com/l/meetup-join/${THREAD}/0?context=${CONTEXT}`;

function target(raw: string) {
  const parsed = parseMeetingUrl(raw);
  assert.ok(parsed.ok, `${raw} should parse`);
  return parsed.target;
}

test("the plain Teams join links parse as before", () => {
  const plain = target(PLAIN);
  assert.equal(plain.platform, "teams");
  assert.equal(plain.nativeId, "19:meeting_NmQ4YjM1ZTEtY2Q3ZC00@thread.v2");
  assert.equal(plain.meetingUrl, PLAIN);
  const numeric = target("https://teams.microsoft.com/meet/2471234567890?p=AbCdEf");
  assert.equal(numeric.nativeId, "2471234567890");
  assert.equal(numeric.passcode, "AbCdEf");
  assert.equal(target("https://teams.live.com/meet/9876543210123?p=x1").baseHost, "teams.live.com");
});

test("links copied from the Teams web client or its launcher join the same meeting", () => {
  const expected = target(PLAIN);
  for (const link of [
    // The web client's address bar.
    `https://teams.microsoft.com/_#/l/meetup-join/${THREAD}/0?context=${CONTEXT}`,
    `https://teams.microsoft.com/v2/?meetingjoin=true#/l/meetup-join/${THREAD}/0?context=${CONTEXT}`,
    // The launcher page a join button opens first.
    `https://teams.microsoft.com/dl/launcher/launcher.html?url=${encodeURIComponent(`/_#/l/meetup-join/${THREAD}/0?context=${CONTEXT}&anon=true`)}&type=meetup-join&deeplinkId=abc&directDl=true&msLaunch=true&enableMobilePage=true&suppressPrompt=true`,
  ]) {
    const got = target(link);
    assert.equal(meetingKey(got), meetingKey(expected), link);
    // The bot is sent the plain join link, not the web client's or launcher's.
    assert.match(got.meetingUrl, /^https:\/\/teams\.microsoft\.com\/l\/meetup-join\//, link);
  }
  const numeric = target(`https://teams.microsoft.com/v2/#/meet/2471234567890?p=AbCdEf`);
  assert.equal(numeric.nativeId, "2471234567890");
  assert.equal(numeric.passcode, "AbCdEf");
});

test("a channel meeting is named by its channel and message", () => {
  const channel = "19%3aabcDEF123%40thread.tacv2";
  const one = target(`https://teams.microsoft.com/l/meetup-join/${channel}/1695812345678?context=${CONTEXT}`);
  const two = target(`https://teams.microsoft.com/l/meetup-join/${channel}/1695899999999?context=${CONTEXT}`);
  assert.equal(one.nativeId, "19:abcDEF123@thread.tacv2/1695812345678");
  assert.notEqual(meetingKey(one), meetingKey(two), "two meetings in one channel are two meetings");
  // A channel link with no message names no single meeting.
  assert.deepEqual(parseMeetingUrl(`https://teams.microsoft.com/l/meetup-join/${channel}`), { ok: false, code: "invalid_join_url" });
});

test("a link pasted without https:// is still a meeting link", () => {
  assert.equal(detectPlatform("teams.microsoft.com/meet/2471234567890?p=AbCdEf"), "teams");
  assert.equal(target("meet.google.com/abc-defg-hij").nativeId, "abc-defg-hij");
  assert.equal(target("  us05web.zoom.us/j/81234567890?pwd=x ").nativeId, "81234567890");
  for (const junk of ["hello", "not a link", "javascript:alert(1)", "ftp://meet.google.com/abc-defg-hij"]) {
    assert.equal(detectPlatform(junk), null, junk);
  }
});

test("look-alike hosts are still refused", () => {
  for (const link of [
    "https://evil.com/teams.microsoft.com/l/meetup-join/x",
    "https://teams.microsoft.com.evil.com/meet/2471234567890",
    `https://evil.com/dl/launcher/launcher.html?url=${encodeURIComponent(`/_#/l/meetup-join/${THREAD}/0`)}`,
    "https://teams.microsoft.com@evil.com/meet/2471234567890",
  ]) {
    assert.equal(parseMeetingUrl(link).ok, false, link);
  }
  // A launcher on the Teams host that carries no meeting is not one.
  assert.deepEqual(parseMeetingUrl("https://teams.microsoft.com/dl/launcher/launcher.html?url=%2F_%23%2Fcalendar"), { ok: false, code: "invalid_join_url" });
});

test("a stored link's meeting key is the same however the meeting was written", () => {
  // Deduplication compares these, not the text: a pasted link and a calendar's copy differ.
  for (const [a, b] of [
    ["https://us05web.zoom.us/j/81234567890?pwd=AbCdEf12", "https://zoom.us/j/81234567890"],
    ["https://meet.google.com/abcdefghij", "meet.google.com/abc-defg-hij"],
    [PLAIN, `https://teams.microsoft.com/_#/l/meetup-join/${THREAD}/0?context=${CONTEXT}`],
  ]) {
    assert.equal(meetingKeyOfUrl(a), meetingKeyOfUrl(b), a);
    assert.equal(meetingKeyOfUrl(a), meetingKey(target(a)));
  }
  assert.notEqual(meetingKeyOfUrl("https://zoom.us/j/81234567890"), meetingKeyOfUrl("https://zoom.us/j/81234567891"));
  for (const none of [null, undefined, "", "https://example.com/meet", "https://zoom.us/my/vanity"]) {
    assert.equal(meetingKeyOfUrl(none), null, String(none));
  }
});
