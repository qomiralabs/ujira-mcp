# Erasing a recipient, and replaying erasures after a restore

Why it works this way: ADR 0005. What is erased and what is kept: `docs/privacy-review.md`.

## A principal asks

They erase it themselves, in the dashboard's API or with a key holding `recipients:write`:

```sh
curl -X POST https://ujira.co/v1/recipients/<recipient id>/erase \
  -H "Authorization: Bearer <project API key>"
```

The answer names the erasure. Asking again answers with the same erasure and changes nothing.

## A person asks us directly

1. Confirm who is asking and which principal paid them, without asking them to send more personal data than the request needs. Find the recipient id with the principal, or from a receipt they hold.
2. Run, with the service database logins in the environment (never the migrator):

   ```sh
   node dist/server/erasure-cli.js erase --principal <id> --project <id> --recipient <id>
   ```

   Locally: `npm run recipients:erasure -- erase ...`. It prints one JSON line with the erasure id and how many copies went, and writes a `recipient_erased` log line to stderr.

3. Tell the principal that their recipient was erased at a person's request, by recipient id.
4. Record the request, its date and the erasure id in the privacy request log. Do not copy the person's details into an issue or a pull request.

## After any restore

A backup holds whatever the database held when it was taken, including people erased since. Before the restored database takes traffic:

1. Collect every erasure since the backup was taken, from either source, into one file:
   - the old database, if it is still reachable: `node dist/server/erasure-cli.js export --after-time <backup time> --after-id 00000000-0000-0000-0000-000000000000 > erasures.jsonl` with the old database's logins;
   - the service logs: every JSON line with `"event":"recipient_erased"` since the backup time, as the host exported them. Both kinds of line can go in the same file; other log lines are skipped and counted.
2. Point the logins at the restored database and run:

   ```sh
   node dist/server/erasure-cli.js replay --file erasures.jsonl
   ```

   It prints how many it applied, how many were already erased, and how many recipients were not in the backup at all. It stops, before changing anything, on a line that says it is an erasure but does not hold the three ids, and names only the line number.

3. Running it twice is safe: the second run applies nothing.
4. Delete `erasures.jsonl` when done. It holds ids only, but it is a list of people who asked to be forgotten.
