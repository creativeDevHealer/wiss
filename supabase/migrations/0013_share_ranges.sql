-- 0013_share_ranges.sql
-- Clips (FR-MTG-005) and expiring public links (FR-MTG-004).
--
-- A clip is a share of part of a meeting: a transcript range and the audio
-- under it, with its text. Modelling it as a share with a range, rather than
-- as a separate artefact, means a clip inherits everything a share already
-- has — expiry, revocation, the audit trail, the authenticated-recipient and
-- public-link modes — and needs no server-side transcoding: the viewer plays
-- the original media between the two offsets.
--
-- public_token_hash already exists (0003). It is the SHA-256 of a random
-- token; the token itself is shown once, at creation, and never stored.

alter table app.session_shares
  add column if not exists range_start_ms int,
  add column if not exists range_end_ms   int,
  add column if not exists title          text;

do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'share_range_sane'
  ) then
    alter table app.session_shares
      add constraint share_range_sane check (
        (range_start_ms is null and range_end_ms is null)
        or (range_start_ms >= 0 and range_end_ms > range_start_ms)
      );
  end if;
end $$;

comment on column app.session_shares.range_start_ms is
  'Clip start in media milliseconds. Null with range_end_ms for a whole-session share.';
comment on column app.session_shares.title is
  'Optional label for a clip, shown to whoever opens it.';

-- The public viewer looks shares up by token hash on every open.
create index if not exists session_shares_public_token
  on app.session_shares (public_token_hash)
  where public_token_hash is not null and revoked_at is null;
