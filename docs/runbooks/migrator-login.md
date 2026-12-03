# Runbook: the migrator login and the serving process

`UJIRA_DB_MIGRATOR_URL` and `UJIRA_DB_BOOTSTRAP_URL` own the schema and are not bound by row level security. The web role faces the internet, so it must never hold either. Since issue #203 the image works like this:

1. The entrypoint sees that the command is the server (`node dist/server/main.js`, the image's own CMD) and that a migrator or bootstrap URL is set.
2. It runs `node dist/server/migrate-main.js` on its own, with the full environment. That process runs every pending migration and exits. A failed or refused run exits 1 and nothing else starts, so the deploy fails its health check and the previous release keeps serving, as before.
3. It starts the server with both URLs removed from the environment. They are not in the server's `process.env` and not in its `/proc/1/environ`.
4. The web and worker roles load only the app, worker and reader logins, and never open a pool on the migrator, whatever the environment holds.

## What changes in production

Nothing has to change. Railway keeps `UJIRA_DB_APP_URL`, `UJIRA_DB_WORKER_URL` and `UJIRA_DB_MIGRATOR_URL` as service variables, and the next deploy migrates and starts exactly as before, with the migration now in its own process. Do not remove `UJIRA_DB_MIGRATOR_URL` from the service: without it nothing migrates on deploy.

The service must not have a custom start command. The image's ENTRYPOINT and CMD start the server (`.railway/railway.ts` sets none). A start command that is not `node dist/server/main.js`, such as `npm start`, still works, but the server then migrates in its own process and only deletes the URLs from `process.env` afterwards, which leaves them in `/proc/1/environ`.

## Before every production deploy

Required, every time. The service holds the migrator URL and not the bootstrap one, so the start step refuses a migration marked `-- bootstrap` with "needs the bootstrap login, and this run is the migrator", the deploy fails its health check, and the site stays on the previous release until the file is run by hand. On 2026-12-03 that kept production down for hours over `1800000000042_embed_session_prune_role.sql`, which creates a role.

1. Find the commit production runs now (the live deployment in Railway) and the commit you are about to deploy, and fetch both.
2. From this repository, run:

   ```sh
   scripts/migrations-needing-bootstrap.sh <commit production runs> <commit to deploy>
   ```

3. Exit 0: nothing in the release needs the bootstrap login. Deploy.
4. Exit 1: it lists the migrations and prints the steps. From a workstation with the bootstrap login, check out the release, `npm ci`, enter the bootstrap and migrator URLs at the prompts it shows (never on the command line, so they stay out of the shell history), and run `npm run db:migrate -- up`. It ends with `db:migrate: up applied ...`. Deploy straight after; the deploy log then shows `migrations up to date, nothing to run`.
5. Exit 2: a usage error or a commit it could not find. Fix the arguments; do not deploy on a check that did not run.

## Checking a deploy

In the deploy logs, in this order:

- `migrations up to date, nothing to run` or `migrations applied N: ...`, from the migration process;
- `migrations ran before start, in their own process; this one holds no migrator login`, from the server;
- `running web,worker`.

If the second line is missing and the first is there, the service has a start command override: clear it. To check the running process directly, from a shell in the service (`railway ssh`), count rather than print, so the value never reaches a terminal or a log:

```sh
tr '\000' '\n' < /proc/1/environ | grep -c '^UJIRA_DB_MIGRATOR_URL='
```

It prints `0`. The shell itself is given the service variables by Railway, so check `/proc/1/environ`, never `env`.

## Rolling back

Redeploy the previous image. It migrates inside the server as before, with the same variables, so no variable changes either way.

## Later

Railway hands every service variable to the running container, so anyone who can read the service's variables can still read the migrator URL. Moving migrations to a separate Railway service or job that alone holds `UJIRA_DB_MIGRATOR_URL` would take it off the serving service entirely. That is a change to where the variable is set and to the deploy order, not to this code.
