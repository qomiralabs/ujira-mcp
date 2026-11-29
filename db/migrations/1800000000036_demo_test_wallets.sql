-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- The testnet demo's test recipient wallets, which the import of the old JSON
-- files brings over so the recycler can still send their test USDC back.
--
-- A wallet's secret key is never stored in the clear: only its AES-256-GCM
-- ciphertext under the key encryption key, sealed to the address it belongs
-- to, so a ciphertext copied to another row does not open there. These are
-- testnet keys holding test money, and they still never appear in plain text
-- in the database, its backups or its logs.
--
-- Like the faucet claims they belong to no tenant and live in the demo
-- schema, which goes when the demo does.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

create table demo.test_wallets (
  address text primary key
    constraint test_wallets_address_format check (address ~ '^[A-Za-z0-9]{1,128}$'),
  -- The ciphertext with the 16 byte tag after it, and the 12 byte nonce.
  secret_ciphertext bytea not null
    constraint test_wallets_ciphertext_length check (octet_length(secret_ciphertext) between 17 and 512),
  secret_nonce bytea not null
    constraint test_wallets_nonce_length check (octet_length(secret_nonce) = 12),
  created_at timestamptz not null
);

-- The order the file keeps them in, oldest first, which is the order the
-- recycler walks and the order the cap forgets them in.
create index test_wallets_oldest_first on demo.test_wallets (created_at, address);

grant select, insert on demo.test_wallets to ujira_app;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

drop table demo.test_wallets;

reset role;
