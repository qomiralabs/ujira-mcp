# Runbook: moving the console's JSON files into Postgres

The live console keeps its state in three files on the service's volume: `console-registry.json` (the mandates the console created, their recipient names, the last faucet claim per wallet), `receipts.json` (one receipt per task) and `test-wallets.json` (the demo's test recipients, secret keys included). `UJIRA_STORE=postgres` serves the registry and the receipt log from the database instead, and the demo's faucet and recycler keep their test wallets in `demo.test_wallets`, sealed, opening a key only to sign with it. This runbook moves them over. It follows section 9 of `docs/adr/0001-product-base.md`.

The cutover is a production change: run it only once the go ahead is given, and never change `UJIRA_STORE` or any other setting on the live service as part of a rehearsal.

## What the import does

`node dist/server/import-file-stores.js` in the image, or `npm run db:import-files --` from a checkout:

- Before it writes anything, it reads every mandate in `console-registry.json` from the chain and compares the principal the mandate holds on chain with the wallet the file names. The file is not trusted on its own: anyone who could edit the volume could otherwise make any wallet the owner of a mandate, with its receipts and recipient names. A mandate the chain gives to another wallet, or that the chain does not hold at all, is skipped together with its recipient names and receipts, and reported as a count. See "Mandates the chain does not vouch for".
- Each wallet that created a mandate in the old console becomes a principal of its own, with a `Main` project and that wallet as its owner, so the person finds their mandates once they sign in. Its mandates follow under that project, named for the shared agent key they were created with, and keep their recipient names.
- Receipts land under their mandate's project. A receipt for a mandate the registry does not hold belongs to a public demo mandate, and goes under the `UJIRA public demo` principal.
- Faucet claims go to `demo.faucet_claims`.
- Test wallets go to `demo.test_wallets`, each secret key sealed with AES-256-GCM under `UJIRA_KEY_ENCRYPTION_KEY` and bound to its own address. No key is ever in plain text in the database. Without the key encryption key the import refuses; `--without-test-wallets` leaves them out instead.
- Every write is an upsert on the record's natural key: running it again writes nothing, and a run cut short is finished by running it again.
- After writing, it reads everything back the way the server will and compares the counts per table and a SHA-256 digest of the registry, faucet claims and receipts from both sides. Each test wallet's ciphertext is opened and checked against the key in the file. It exits 0 only when all of it matches.

It reads the files and never writes, moves or changes their modes. It prints counts and digests, never a record's values: no address, task id, label or key.

| Flag                      | Meaning                                                                                                                                                                       |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--data-dir <dir>`        | Where `console-registry.json` and `test-wallets.json` are. Required.                                                                                                          |
| `--receipts <file>`       | The receipt log, default `<dir>/receipts.json`.                                                                                                                               |
| `--dry-run`               | Read and check the files and the settings, read each console mandate from the chain as the import does, print what each table would hold, write nothing and open no database. |
| `--allow-skips`           | Import the rest when the chain does not vouch for some console mandates. Without it, any skip makes the import write nothing and exit 1.                                      |
| `--without-test-wallets`  | Leave the test wallets out.                                                                                                                                                   |
| `--allow-remote-database` | Needed for any database not on this machine, Render included. Without it the import refuses a remote or hosted URL.                                                           |

It also refuses when `UJIRA_STORE` is already `postgres`: the database is then the store, and the files are older than it, so importing them would put stale receipts back.

It needs the server's own settings: `UJIRA_MANDATE_ID` and `UJIRA_AGENT_SECRET` (the agent key names the imported mandates' agent), the `UJIRA_DB_*` URLs with the migrations applied, `UJIRA_KEY_ENCRYPTION_KEY` for the test wallets, and a reachable Stellar RPC (`UJIRA_RPC_URL`, the testnet RPC by default) to read the mandates from. Each read is bounded by a 10 second deadline.

## Reading the report

```
table                 files  database  inserted  updated  unchanged
principals                N         N         0        0          0
console mandates          N         N         N        0          0
public demo mandates      N         N         N        0          0
recipient names           N         N         N        0          0
receipts                  N         N         N        0          0
faucet claims             N         N         N        0          0
test wallets              N         N         N        0          0
import: digest of the files    <sha256>
import: digest of the database <sha256>
import: verified, the database holds exactly what the files hold
```

`files` and `database` must be equal on every row, and the two digests equal. A second run shows every row as `unchanged`. Any difference is printed as a count with the table it is in, and the exit code is 1.

The `files` column counts what the chain vouched for: a skipped mandate and its receipts are not in it. Skips are printed under the table as counts, never as addresses:

```
import: N console mandate(s) skipped: the chain names another principal than the registry
import: N console mandate(s) skipped: the chain holds no such mandate
import: N receipt(s) of the skipped mandates left out with them
```

## Mandates the chain does not vouch for

The public demo mandate's receipts are not checked this way: they belong to UJIRA's own principal, never to a wallet the file names. Every console mandate is.

- **Another principal on chain.** The registry was edited, or written wrongly. Do not import that mandate under the file's wallet. Find out how the file came to differ before going on.
- **No such mandate on chain.** The mandate's contract is not on the network the import reads: the wrong `UJIRA_RPC_URL`, a testnet reset, or an edited address. Check the RPC first.
- **The chain does not answer.** A timeout or an RPC outage stops the run with `the chain did not answer a mandate read (...); nothing was imported`, and exit code 1, with or without `--allow-skips`. A mandate that could not be read is never counted as one the chain does not hold. Nothing has been written, since every mandate is read before the first write: run it again once the RPC answers.

Without `--allow-skips`, any skip makes the dry run and the import exit 1, and the import writes nothing. Once the skipped mandates are understood and are meant to stay out, run the same command with `--allow-skips`: the rest is imported and verified, and the skips are printed with it. A skipped mandate is never imported later by accident: each run checks the chain again, and lands it only once the chain names the file's wallet.

## The cutover

1. **Deploy with Postgres reachable and the files still the store.** The release that carries this command, the migrations up to `1800000000040_demo_test_wallets_forget`, `UJIRA_STORE=file` (or unset), the `UJIRA_DB_*` URLs pointing at the Render database and `UJIRA_KEY_ENCRYPTION_KEY` set. The server runs the migrations on start.
2. **Dry run where the files are**, in a shell on the running service, so it sees the volume and the service's environment:
   ```sh
   node dist/server/import-file-stores.js --data-dir "${UJIRA_DATA_DIR:-$(dirname "$UJIRA_RECEIPTS_FILE")}" --receipts "$UJIRA_RECEIPTS_FILE" --allow-remote-database --dry-run
   ```
   Every file must be `found`, no problem printed and no mandate skipped. Note the counts. If a mandate is skipped, stop and work through "Mandates the chain does not vouch for" before going on.
3. **Import** at a quiet hour: the same command without `--dry-run`. It must end with `verified`. Keep the printed table for the record: counts only.
4. **Import again** straight away. Every row must read `unchanged`, unless a request wrote to the files in between, which the second run brings over.
5. **Switch:** set `UJIRA_STORE=postgres` and redeploy. The deploy log says `store: postgres`. With the demo's treasury set, the server now needs `UJIRA_KEY_ENCRYPTION_KEY` to start, the same key the import sealed the test wallets with: under another key no test wallet opens, and the recycler logs each one as `failed (key_not_opened)`.
6. **Check:** the console lists the same mandates for a known wallet, a known task's receipt is there, `GET /healthz` is green, and after one recycle interval (`UJIRA_RECYCLE_INTERVAL_SECONDS`) the log has no `recycle of test wallet ... failed (key_not_opened)` line. Then check with `stat` that none of the three files changed after step 4 started. If one did, a request reached the old deployment in the window between the last import and the switch: see "Writes in the window".
7. **Keep the files** read only on the volume for 30 days, then delete all three. Copying them off and taking the volume off the service, so deploys overlap, is in `docs/runbooks/stateless-deploys.md`. From the switch on, the server neither reads nor writes `test-wallets.json`: new test wallets go to `demo.test_wallets` and the recycler reads them from there. Delete `test-wallets.json` with the others, since it holds secret keys in the clear, and sooner if the check in step 6 is clean and no rollback is wanted: a rollback to the files after it is gone loses only the test USDC the old wallets still hold.

## Writes in the window

Between the last import and the moment the new deployment takes traffic, the old deployment may still write a receipt or a mandate to the files. The import cannot be run after the switch, because it refuses once `UJIRA_STORE=postgres`, and it should not be: a receipt that moved on in Postgres would be put back to its older state in the file.

So keep the window short and quiet. If `stat` shows a file changed in it, the records written in the window are only in the files: every record carries the time it was written, so find the ones later than the start of step 4, and bring them over by hand through the console or the API. Do not set `UJIRA_STORE=file` in a shell to force the import.

## Rolling back

Before the switch, nothing has changed for the running service: the files are still the store. After it, set `UJIRA_STORE=file` and redeploy to go back to the files, which the server stopped writing at the switch: whatever happened in Postgres since then is not in them, test wallets made since included, so the recycler on the files does not see them. The imported rows can stay; a later import is an upsert over them.

## Rehearsing

Rehearse on a copy of the files, read in place, into a throwaway database on this machine, with a throwaway agent key and key encryption key. Record counts and digests only. Never copy the files into a repository, a worktree, a fixture or a shared folder, and delete the copy when the rehearsal is done: `test-wallets.json` holds secret keys.
