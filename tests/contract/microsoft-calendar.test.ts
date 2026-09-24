import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MICROSOFT_EVENT_FIELDS,
  listMicrosoft,
  normaliseMicrosoftEvent,
} from "../../src/lib/server/workers/calendar";
import { withFetch } from "./harness";

const TEAMS_URL =
  "https://teams.microsoft.com/l/meetup-join/19%3ameeting_123%40thread.v2/0?context=%7B%22Tid%22%3A%22123%22%7D";

test("normalises a Microsoft calendar occurrence and its Teams join URL", () => {
  const event = normaliseMicrosoftEvent(
    {
      id: "AAMkAGI2",
      subject: "Pipeline review",
      start: { dateTime: "2026-09-24T09:00:00.0000000", timeZone: "UTC" },
      end: { dateTime: "2026-09-24T09:45:00.0000000", timeZone: "UTC" },
      isAllDay: false,
      isCancelled: false,
      responseStatus: { response: "accepted" },
      onlineMeeting: { joinUrl: TEAMS_URL },
      organizer: { emailAddress: { address: "Owner@Example.com" } },
      attendees: [
        {
          emailAddress: { address: "owner@example.com", name: "Private display name is ignored" },
          status: { response: "accepted" },
          type: "required",
        },
        {
          emailAddress: { address: "room@example.com" },
          status: { response: "accepted" },
          type: "room",
        },
      ],
    },
    "owner@example.com",
  );

  assert.ok(event);
  assert.equal(event.externalId, "microsoft:AAMkAGI2");
  assert.equal(event.startsAt, "2026-09-24T09:00:00.000Z");
  assert.equal(event.endsAt, "2026-09-24T09:45:00.000Z");
  assert.equal(event.target?.platform, "teams");
  assert.equal(event.conferenceUrl, new URL(TEAMS_URL).toString());
  assert.equal(event.selfResponse, "accepted");
  assert.deepEqual(event.attendees, [
    { email: "owner@example.com", organizer: true, self: true, response: "accepted" },
  ]);
  assert.equal(event.organizerEmail, "owner@example.com");
});

test("uses links in an Outlook body preview and preserves a declined response", () => {
  const event = normaliseMicrosoftEvent({
    id: "event-two",
    subject: "Customer call",
    start: { dateTime: "2026-09-25T11:00:00Z", timeZone: "UTC" },
    end: { dateTime: "2026-09-25T12:00:00Z", timeZone: "UTC" },
    responseStatus: { response: "declined" },
    bodyPreview: "Join at https://zoom.us/j/81234567890?pwd=AbCdEf12",
  });

  assert.ok(event);
  assert.equal(event.target?.platform, "zoom");
  assert.equal(event.selfResponse, "declined");
});

test("lists every Microsoft Graph calendar page with read-only selected fields", async () => {
  const next = "https://graph.microsoft.com/v1.0/me/calendarView?$skiptoken=next-page";
  await withFetch(
    [
      {
        method: "GET",
        url: "https://graph.microsoft.com/v1.0/me/calendarView",
        response: [
          { json: { value: [{ id: "one" }], "@odata.nextLink": next } },
          { json: { value: [{ id: "two" }] } },
        ],
      },
    ],
    async (mock) => {
      const events = await listMicrosoft("access-token");
      assert.deepEqual(events, [{ id: "one" }, { id: "two" }]);
      assert.equal(mock.calls.length, 2);
      const first = new URL(mock.calls[0].url);
      assert.equal(first.searchParams.get("$select"), MICROSOFT_EVENT_FIELDS);
      assert.equal(first.searchParams.get("$top"), "250");
      assert.ok(first.searchParams.get("startDateTime"));
      assert.ok(first.searchParams.get("endDateTime"));
      assert.equal(mock.calls[0].headers.authorization, "Bearer access-token");
      assert.equal(mock.calls[0].headers.prefer, 'outlook.timezone="UTC"');
      assert.equal(mock.calls[1].url, next);
      assert.ok(mock.calls.every((call) => call.signal), "every Graph call has a timeout");
    },
  );
});

test("does not follow a Graph next link to another origin", async () => {
  await withFetch(
    [
      {
        method: "GET",
        url: "https://graph.microsoft.com/v1.0/me/calendarView",
        response: { json: { value: [], "@odata.nextLink": "https://example.com/stolen" } },
      },
    ],
    async () => {
      await assert.rejects(() => listMicrosoft("access-token"), /invalid next link/);
    },
  );
});
