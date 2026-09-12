-- 0001_foundations.sql
-- Extensions, schemas, ULID generation, enumerations.
-- Technical Design §4.1. Every identifier is snake_case; every key is a ULID.

create extension if not exists pgcrypto;
create extension if not exists citext;
create extension if not exists pg_trgm;   -- Hebrew substring search, §4.3
create extension if not exists vector;    -- §4.4 embeddings

create schema if not exists app;
create schema if not exists jobs;

-- ---------------------------------------------------------------------------
-- ULID. Lexicographically sortable by creation time, 128-bit, URL-safe.
-- Crockford base32, 10 chars of millisecond timestamp + 16 chars of randomness.
-- ---------------------------------------------------------------------------
create or replace function app.ulid() returns char(26)
language plpgsql volatile as $$
declare
  alphabet  constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  ms        bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  out       text := '';
  i         int;
  rand      bytea := gen_random_bytes(10);
begin
  -- 10 characters of timestamp, most significant first.
  for i in 1..10 loop
    out := substr(alphabet, (ms % 32)::int + 1, 1) || out;
    ms := ms / 32;
  end loop;
  -- 16 characters of randomness, 5 bits at a time out of 80 random bits.
  for i in 0..15 loop
    out := out || substr(
      alphabet,
      ((get_byte(rand, (i * 5) / 8) << 8 | get_byte(rand, least(((i * 5) / 8) + 1, 9)))
        >> (11 - ((i * 5) % 8)) & 31)::int + 1,
      1);
  end loop;
  return out;
end $$;

-- ---------------------------------------------------------------------------
-- Enumerations §4.1
-- ---------------------------------------------------------------------------
do $$ begin
  create type app.session_source as enum ('bot','browser','upload');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.session_status as enum (
    'scheduled','dispatching','joining','waiting_room','capturing','captured',
    'transcribing','transcribed','summarising','ready','failed','cancelled','deleted');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.meeting_platform as enum ('zoom','meet','teams','other');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.member_role as enum ('admin','member','viewer');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.transcript_lang as enum ('he','en');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.ledger_kind as enum ('grant','hold','consume','release','topup','expire','adjust');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.delivery_channel as enum ('email','whatsapp','in_app');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.delivery_status as enum ('queued','sent','delivered','failed','suppressed');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.integration_kind as enum ('google_calendar','zoom','whatsapp','microsoft');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.integration_status as enum ('active','expired','revoked','error');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.trigger_kind as enum ('objection','direct_question','buying_signal','pain_point',
    'stall','competitor_named','pricing_raised','manual');
exception when duplicate_object then null; end $$;

do $$ begin
  create type app.embed_source as enum ('utterance','kb_chunk','summary');
exception when duplicate_object then null; end $$;
