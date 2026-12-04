-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- A recipient's label sealed like its email, so someone who can read the
-- database, or a backup of it, cannot read the names people gave their
-- recipients.
--
-- The label is sealed with AES-256-GCM under the key encryption key, bound to
-- the recipient's principal, project and id. Lookup by name and the rule that
-- a name is used once per mandate, in any case, need something the database
-- can compare, so each row also holds a keyed hash of the case folded label:
-- HMAC-SHA256 under a key derived per project from a separate hash key, which
-- is never the encryption key. label_key_version names the hash key the row
-- was hashed under, so the hash key can be rotated by rehashing row by row.
--
-- Deploys overlap, so the previous release still reads and writes the plain
-- label while this one starts. The column therefore stays, and only stops
-- being required: new rows leave it null, and the backfill
-- (npm run db:backfill-recipient-labels) seals every existing row and clears
-- its plain label, verifying each one. Dropping the column, and validating the
-- checks below, is a contract migration in a later release, once the backfill
-- reports nothing left.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

alter table ujira.recipients
  add column label_ciphertext bytea,
  add column label_nonce bytea,
  add column label_hash ujira.hash32,
  add column label_key_version bigint;

-- The previous release still writes the label on every insert, so dropping
-- the requirement changes nothing for it; only this release leaves it null.
-- squawk-ignore ban-drop-not-null
alter table ujira.recipients alter column label drop not null;

-- Not valid, so adding them reads no row. Every existing row has a plain
-- label and no sealed one, which both checks allow, and every new row is
-- checked. The contract migration that drops the plain column validates them.
alter table ujira.recipients
  add constraint recipients_label_sealed_whole check (
    (label_ciphertext is null and label_nonce is null and label_hash is null
      and label_key_version is null)
    or (
      label_ciphertext is not null and label_nonce is not null and label_hash is not null
      and label_key_version is not null
      -- At least the 16 byte tag and one byte; at most 100 characters of four bytes.
      and octet_length(label_ciphertext) between 17 and 416
      and octet_length(label_nonce) = 12
      and label_key_version between 1 and 1000000
    )
  ) not valid;

alter table ujira.recipients
  add constraint recipients_label_present check (
    label is not null or label_ciphertext is not null
  ) not valid;

-- The uniqueness the plain index gave, for sealed rows: one hash per mandate.
-- Recipients is a small table, one row per person a principal pays, so the
-- build holds writes to it only briefly, and never past the statement timeout
-- above. A concurrent build would need a migration of its own, outside this
-- transaction, between two releases.
-- squawk-ignore require-concurrent-index-creation
create unique index recipients_label_hash_per_mandate
  on ujira.recipients (principal_id, project_id, mandate_id, label_hash);

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop index ujira.recipients_label_hash_per_mandate;
alter table ujira.recipients drop constraint recipients_label_present;
alter table ujira.recipients drop constraint recipients_label_sealed_whole;
-- A row whose label is only sealed stops the rollback here, which is the right
-- answer: the release before this one cannot read it.
alter table ujira.recipients alter column label set not null;
alter table ujira.recipients
  drop column label_key_version,
  drop column label_hash,
  drop column label_nonce,
  drop column label_ciphertext;

reset role;
