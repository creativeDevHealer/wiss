-- The last time the capture scan saw a person in the meeting besides the bot.
-- A provider that drops people from its participant list when they leave
-- would otherwise make "everyone left" look like "nobody came yet".
alter table app.sessions add column if not exists humans_seen_at timestamptz;
