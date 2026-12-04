# Runbook: deploys without downtime (no volume on the service)

While the `ujira-mcp` service has a volume mounted at `/data`, Railway never runs two deployments of it at once: every deploy stops the old container before the new one starts, and a deploy that fails its health check leaves ujira.co down until someone restarts the previous deployment by hand. With `UJIRA_STORE=postgres` the server keeps nothing on disk, so the volume can go. Without it Railway starts the new deployment, waits for `/healthz`, moves traffic over, and only then stops the old one. A deploy that never gets healthy is dropped and the old one keeps serving.

This runbook takes a final copy of `/data`, detaches the volume, and turns on the overlap and draining settings. Detaching is a production change: run it only with the owner's go ahead, after the 30 day hold on the old files (until 2026-12-30) or earlier if the owner agrees. The files stay on the detached volume until it is deleted, so detaching early does not end the hold.

## What uses `/data`

With `UJIRA_STORE=postgres`, nothing in the running service reads or writes `/data`:

| What                                                        | File store (`UJIRA_STORE=file`, the default)              | `UJIRA_STORE=postgres`                                                     |
| ----------------------------------------------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------- |
| Receipt log                                                 | `UJIRA_RECEIPTS_FILE`, `/data/receipts.json` in the image | `ujira.receipt_log`                                                        |
| Console registry (mandates, recipient names, faucet claims) | `console-registry.json` in `UJIRA_DATA_DIR`               | `ujira.console_tenants`, `ujira.console_mandates` and `demo.faucet_claims` |
| Demo test wallets                                           | `test-wallets.json` in `UJIRA_DATA_DIR`                   | `demo.test_wallets`, keys sealed                                           |
| Entrypoint                                                  | makes the directories and hands them to the `node` user   | touches no directory                                                       |
| Start check                                                 | refuses to start unless both directories are writable     | none                                                                       |
| Worker role                                                 | nothing on disk                                           | nothing on disk                                                            |
| Logs                                                        | stdout only                                               | stdout only                                                                |

The one command that reads the old files, `node dist/server/import-file-stores.js --data-dir <dir>`, is run by hand and refuses once `UJIRA_STORE=postgres`. Static files (`/app/site`, `/app/console/dist`, `/app/embed/dist`) are part of the image and only read.

`test/console-store.db.test.ts` starts the web role on Postgres with the demo's treasury set and no data directory, then again with a read only one, and checks that nothing was made or written. `scripts/check-image.sh` (the `image` CI job) runs the real image with both roles on a read only root file system and no volume, and checks that `/healthz` answers. On the same file system the file store refuses to start with `UJIRA_STORE=file cannot write to the directory of UJIRA_RECEIPTS_FILE: mount a writable volume there, or set UJIRA_STORE=postgres`.

## Two deployments at once

During a deploy the old and the new deployment overlap. This is safe because:

- **Migrations.** The new deployment migrates before it listens. Each instance waits for the migration tool's advisory lock, for up to 5 minutes: one runs the migrations and the others find nothing to do (`src/db/migrate-start-concurrent.test.ts`, and step 5 of `scripts/check-image.sh` with two containers). The old release keeps serving on the new schema until it stops, so every migration must be expand only: add, never drop or rename, in the same release that starts using it. Contract in a later release, once no running release reads the old shape.
- **The job queue.** Graphile Worker takes each job under a row lock, runs one job of a queue at a time across every runner, and enqueues each cron tick from one runner only (its `known_crontabs` row is updated with a guard on the last run). `src/worker/queue.db.test.ts` runs two runners on one database and checks that each job runs once and no queue runs two jobs at once.
- **Stopping.** After the overlap the old deployment gets SIGTERM. It stops listening, lets requests in flight finish for up to 10 seconds, stops the worker (jobs still running finish or go back to the queue), and exits within its 20 second budget, which is less than the 30 second draining time before SIGKILL.
- **Timers.** The mandate keep alive first runs 60 seconds after start and the demo recycler after one interval, so the new deployment does not repeat a run the old one is doing during a 20 second overlap.
- **State in memory.** Only health heartbeats and the per process rate limits of the console API and the public MCP. Once the new deployment is live the old one gets no new requests, so no limit is doubled in practice.

## Before you start

- The release with this change is live. In the deploy log, the web role says `store: postgres`.
- `UJIRA_STORE=postgres` is set and no variable points into `/data`. This prints names only, never values:
  ```sh
  railway variables --service ujira-mcp --environment production --json |
    node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{for(const[k,v]of Object.entries(JSON.parse(s))){if(k==="UJIRA_STORE")console.log(k+"="+v);else if(String(v).startsWith("/data"))console.log(k+" points into /data")}})'
  ```
  The output must be exactly `UJIRA_STORE=postgres`. A variable named here must be removed or moved first.
- An SSH key is registered with Railway for the person running this (`railway ssh keys`); `railway ssh` and `railway volume files` need one.
- `npm ci` in a checkout of the commit that carries this runbook, linked to the service: `railway link --project ujira-mcp --environment production --service ujira-mcp`.
- The uptime monitors are paused, and it is the quiet hour, 04:00 to 06:00 UTC.

## 1. Copy `/data` to the workstation

The files hold every test wallet's secret key in the clear. The copy stays on the workstation, in a folder only you can read, and never in a repository, a worktree, a shared folder, a chat or a ticket.

```sh
umask 077
mkdir -p ~/ujira-archive && chmod 700 ~/ujira-archive
stamp=$(date -u +%Y%m%dT%H%MZ)

# What is there, with sizes, times and digests, for the record.
railway ssh -- sh -c 'cd /data && ls -la --time-style=full-iso && sha256sum -- *' \
  | tee ~/ujira-archive/ujira-data-$stamp.listing

# Nothing changed after the switch to Postgres: with the time of the switch
# in UTC in place of the one shown, this must print 0.
railway ssh -- sh -c 'find /data -type f -newermt "2026-11-30 06:00:00 UTC" | wc -l'

# One archive on the container, and its digest.
railway ssh -- sh -c 'umask 077 && tar -C /data -czf /tmp/ujira-data.tar.gz . && sha256sum /tmp/ujira-data.tar.gz'

# Brought over as base64, so the terminal cannot change a byte, then checked.
railway ssh -- base64 -w0 /tmp/ujira-data.tar.gz \
  | tr -d '\r\n' | base64 -d > ~/ujira-archive/ujira-data-$stamp.tar.gz
sha256sum ~/ujira-archive/ujira-data-$stamp.tar.gz
tar -tzvf ~/ujira-archive/ujira-data-$stamp.tar.gz

# The copy on the container goes.
railway ssh -- rm -f /tmp/ujira-data.tar.gz
```

The two SHA-256 digests of the archive must be equal, and the listing of the archive must name every file in the first listing, with the same sizes. If they differ, run the archive steps again; do not go on.

As a second copy, `railway volume files -v ujira-mcp-volume download / ~/ujira-archive/ujira-data-$stamp-files` downloads the same files through Railway's volume API; compare their `sha256sum` with the first listing.

Encrypt the archive at rest if the workstation's disk is not encrypted (`gpg --symmetric --cipher-algo AES256`, passphrase in the team's password manager), and delete the plain copy.

## 2. Detach the volume and turn on overlap

`.railway/railway.ts` already states the target: the volume is declared but not mounted, and the deploy settings carry `overlapSeconds: 20` and `drainingSeconds: 30` next to `healthcheckPath: '/healthz'` and `healthcheckTimeout: 60`.

```sh
railway config plan --verbose
```

Run `railway` directly, not under `timeout` or another wrapper: the configuration file checks the CLI's version through the command that started it, and fails under a wrapper. The plan must show exactly this, and nothing to add or destroy:

```
Plan: 0 to add, 2 to change, 0 to destroy
  ~ Update ujira-mcp deploy.drainingSeconds, deploy.overlapSeconds
    └ deploy.drainingSeconds (null → 30)
    └ deploy.overlapSeconds (null → 20)
  ~ Update ujira-mcp volumeAttachments.ujira-mcp-volume.mountPath, volumeAttachments.ujira-mcp-volume.volume
    └ volumeAttachments.ujira-mcp-volume.mountPath ("/data" → null)
    └ volumeAttachments.ujira-mcp-volume.volume ("volume.ujira-mcp-volume" → null)
```

It counts the detach as destructive; nothing is deleted, and the volume keeps its files. Then:

```sh
railway config apply
```

and confirm the prompt. Railway redeploys the service. This one deploy may still stop the old container first, because the old deployment has the volume; that is why it runs at the quiet hour. If no deployment starts, run `railway redeploy --service ujira-mcp`.

Without the configuration file, the same change is: `railway volume detach --volume ujira-mcp-volume`, then in the dashboard under the service's Settings, Deploy, set the overlap to 20 seconds and the draining time to 30 seconds, and keep the health check path `/healthz`.

## 3. Check

- `railway volume list` shows `ujira-mcp-volume` attached to nothing.
- The deploy log shows `store: postgres`, `running web,worker` and the worker's `ready, tasks ...` line, and no error.
- `curl -fsS https://ujira.co/healthz` answers `{"status":"ok"}`, and `/healthz/deep` shows no check `failing`.
- `railway ssh -- sh -c 'ls -A /data; grep " /data " /proc/mounts || echo "no mount"'` prints only `no mount`.
- The overlap works. In one terminal:
  ```sh
  while true; do curl -s -o /dev/null -w '%{http_code} %{time_total}\n' https://ujira.co/healthz; sleep 0.5; done
  ```
  In another, `railway redeploy --service ujira-mcp`. Every line must read 200 through the whole deploy, and `railway logs` must show the new deployment's `ready on testnet` before the old one's `web stopped`.
- Unpause the uptime monitors.

## Rolling back

- **A deploy fails its health check.** Nothing to do: the old deployment keeps serving. Read the failed deployment's log, fix, deploy again.
- **Something needed `/data` after all.** Mount the volume again: `git revert` the commit that changed `.railway/railway.ts`, then `railway config plan` (it shows the mount coming back and both settings going to null) and `railway config apply`. Or `railway volume attach --volume ujira-mcp-volume` and set the mount path to `/data` in the dashboard. The files are on the volume as they were. A service with the volume mounted again stops before it starts on every deploy, as before.
- **The overlap causes trouble on its own.** Set `overlapSeconds` and `drainingSeconds` back to null in the file and apply; the volume can stay detached.

## Afterwards

On or after 2026-12-30, with the owner's go ahead: delete the volume (`railway volume delete --volume ujira-mcp-volume`), remove its block from `.railway/railway.ts` in a pull request, and check that `railway config plan` then shows no change. Delete the workstation copy at the same time unless the owner asks to keep it longer: `test-wallets.json` holds testnet secret keys, and every record in the files is in Postgres.
