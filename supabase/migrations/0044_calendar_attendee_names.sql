-- 0044_calendar_attendee_names.sql
-- Calendar attendee names are no longer read. Owner decision (reference screens
-- 17 and 33): the Google Calendar integration reads upcoming meetings and join
-- links. The sync stopped requesting displayName (workers/calendar.ts); this
-- removes what earlier syncs stored, and the vocabulary suggestions harvested
-- from it. Speaker names come from the meeting itself — the bot provider and
-- the recogniser.
--
-- Attendee emails, the organiser flag, self and the response status stay: they
-- are what participants (C15), "my action items" and the organiser / all-
-- participants summary recipients are built from.
--
-- Forward-only and idempotent: every statement can run twice.

update app.calendar_events
   set attendees = (
         select coalesce(
                  jsonb_agg(case when jsonb_typeof(a.value) = 'object' then a.value - 'name' else a.value end
                            order by a.ord),
                  '[]'::jsonb)
           from jsonb_array_elements(attendees) with ordinality as a(value, ord))
 where jsonb_typeof(attendees) = 'array'
   and attendees @? '$[*].name';

-- Harvested from invitations and never accepted (open or dismissed). Terms a
-- member accepted are in vocabulary_terms as their own choice and stay.
delete from app.vocabulary_suggestions
 where source = 'calendar' and accepted_at is null;

comment on column app.calendar_events.attendees is
  '[{email, organizer, self, response}] — never names (0044). Input to participants (C15) and the summary recipients.';
