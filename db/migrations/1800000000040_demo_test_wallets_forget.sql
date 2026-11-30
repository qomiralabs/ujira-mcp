-- expand
-- SPDX-License-Identifier: Apache-2.0
-- Copyright 2026 Qomira Labs
--
-- With UJIRA_STORE=postgres the demo keeps the test wallets it makes in
-- demo.test_wallets, and forgets the oldest past its cap as the file did.
-- Delete is the one privilege that needs; the app still cannot change a
-- stored ciphertext.

-- Up Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

grant delete on demo.test_wallets to ujira_app;

reset role;

-- Down Migration
set local lock_timeout = '5s';
set local statement_timeout = '60s';

set local role ujira_owner;

revoke delete on demo.test_wallets from ujira_app;

reset role;
