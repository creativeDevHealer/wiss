-- 0015_inbound_webhooks.sql
-- What the inbound webhooks need to find the right rows. §13.4, §15.
--
-- consents.phone_hash — FR-DLV-023. A STOP reply names a phone number, and
-- numbers are stored encrypted with a random IV, so no query can match one.
-- An HMAC of the E.164 number under a server-held key is findable by equality
-- and useless to anyone reading the table. Rows written before this column
-- are matched by decryption on the first STOP and get their hash then.
--
-- integrations.external_user_id — FR-INT-014. Zoom's deauthorization event
-- identifies the account by Zoom user id, not by email; the connection has to
-- record it to be removable from Zoom's side.

alter table app.consents
  add column if not exists phone_hash text;

create index if not exists consents_whatsapp_phone_hash
  on app.consents (phone_hash)
  where channel = 'whatsapp' and revoked_at is null;

alter table app.integrations
  add column if not exists external_user_id text;

create index if not exists integrations_external_user
  on app.integrations (kind, external_user_id)
  where external_user_id is not null;

comment on column app.consents.phone_hash is
  'HMAC-SHA256 of the E.164 number (src/lib/server/phone.ts). For lookup only.';
comment on column app.integrations.external_user_id is
  'The provider''s id for the connected account, as its webhooks name it.';
