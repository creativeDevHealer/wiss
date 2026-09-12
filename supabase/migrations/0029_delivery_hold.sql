-- 0029_delivery_hold.sql
-- [assistant-delivery] A delivery held until the owner confirms the exact
-- address list. FR-DLV-003, §13.1.
--
-- Alone in its file on purpose: scripts/migrate.mjs applies each file inside
-- one transaction, and Postgres refuses to *use* an enum value in the
-- transaction that added it. 0030 (a separate transaction) is the first file
-- that refers to 'awaiting_confirmation'.

alter type app.delivery_status add value if not exists 'awaiting_confirmation';
