# CLAUDE.md

> **Migrated to the fleet dev/release paradigm 2026-08-25** (third app, after
> data_acquisition and monday). Conventions:
> `data_acquisition/docs/migration_CLAUDE.md` Part 1. Dev clone:
> `~/apps/hhm_rpp_siemens`; `/opt/apps/hhm_rpp_siemens` is build output produced
> ONLY by `build-release.sh`. Cutover verified over two cron cycles
> (2026-08-25 19:46 + 20:16 UTC: both families, all `RELEASE_SHA=1bd5828`,
> zero `dev-tree`).

**hhm_rpp_siemens** is a Node.js parser: it incrementally reads Siemens equipment
`Application.log` files (fetched to `/opt/resources/acqu_files/<SME>/` by
data_acquisition every 30 min), parses new lines since the last run, and
bulk-inserts to PostgreSQL (`log.siemens_ct`, `log.siemens_mri`, `log.siemens_cv`).
Run-once by design — triggered on a schedule, not a long-running service.

## Run arguments (job families)

| argv | boot query | systems | status |
| --- | --- | --- | --- |
| `SIEMENS_CT` | Siemens, modality `%CT`, run_group 1, process_log | 11 (2026-08-25) | **live** — svc crontab, every 30 min; run logs start ~`:20:15` / `:50:15` (seen 2026-12-22) |
| `SIEMENS_MRI` | Siemens, modality `MRI`, run_group 1, process_log | 1 (2026-08-25) | **live** — svc crontab, every 30 min; run logs start ~`:20:38` / `:50:38` (seen 2026-12-22) |
| `SIEMENS_CV` | Siemens, modality `CV/IR`, run_group 1, process_log | 1 (2026-12-22): SME10007, AppEventLog | **deferred on dev** — no cron line, no smoke run, and data_acquisition's SME10007 pull is not scheduled either (owner decision 2026-12-22: the priority is the staging server). Was 0 systems ("dead by config", owner decision 2026-08-25); the dev DB enabled SME10007 on 2026-11-10. Before it runs on any server, that DB needs `log.siemens_cv.medcom_text` |

Incremental mechanism (CT, MRI, CV Evtlog): Redis key `<SME>.<file_name>` (e.g. `SME01074.Application.log`)
holds the last parsed **line**; a run reads the file top-down until it hits that
line, inserts the new rows, then advances the cursor **after** a successful insert.
Overlapping runs of the same family would double-insert — cron entries must use
`flock -n`.

CV AppEventLog (`regex_models` = `["cv_app_event_line"]`, today only SME10007;
`jobs/win_10/siemens_cv_app_event.js`, ported from PROD 2026-12-22): reads the
daily `XA<serial>_<yyyy_mm_dd>_AppEventLog.txt` files that data_acquisition's
`siemens_cv_logfiles_zip.sh` publishes (complete days only, never rewritten) into
`${DATA_STORE_DEV}/<SME>`. Parsed file names go in the Redis **set**
`<SME>.parsed_siemens_cv_app_event`, added only after the file's transaction
commits; each file deletes and re-inserts its system's day (site time zone), so a
re-parse replaces rather than duplicates. Deleting a set member makes that day
re-parse on the next run. Rows carry `log.siemens_cv.medcom_text` — a DB without
that column fails every CV insert (Evtlog included).

## Schedule (shared svc crontab — `sudo crontab -u svc -l`)

Installed 2026-08-25 in the *DAILY OR MORE FREQUENT* section, hardened from day
one: absolute `/usr/bin/docker`/`/usr/bin/flock`, `flock -n` (cursor advances
after insert — overlap would double-insert), `-T`, direct `node index.js <FAMILY>`
argv, bounded single-`>` `.out` files in `/opt/run-logs/hhm_rpp_siemens/`.
Originally `15,45` with `sleep 55`/`65` (`:15:55`/`:16:05`); by 2026-12-22 the
runs start at `:20`/`:50` (run-log stamps; the crontab is the authority — read
it before choosing a smoke-run minute). The schedule is host configuration —
changing a cadence needs no release.

Historical note: before 2026-08-25 this app had **never run on this server**
(zero `util.app_run_logs` rows, empty `log.siemens_*` tables, no cron entry
anywhere) while data_acquisition fetched its source files every 30 min. First
data: 2026-08-25 dev smokes (`dev-tree` rows), first release runs on `1bd5828`.

## KNOWN WARTS (deliberate — do not "fix" casually)

- **Shared image.** Compose runs `image: hhm_rpp:${IMAGE_TAG}` — the image is
  **owned and built by hhm_rpp_ge** (`hhm_rpp_ge/docker/Dockerfile`); philips
  and siemens have no Dockerfile on purpose. Do NOT retag or rebuild it from
  this repo. Since ge's migration (2026-08-26) this app runs `IMAGE_TAG=svc`:
  ge's dev trees build `hhm_rpp:<username>`, ge's release builds `hhm_rpp:svc`
  and re-points the `staging` alias at the same image for un-migrated philips.
  Per-consumer identity tags were considered and rejected: the image carries no
  app code, and runtime identity is decided by `RUN_USER`/entrypoint.
- **No entrypoint log-dir repair.** The gosu entrypoint is baked into ge's image
  and only drops privileges — it cannot `mkdir`/chown the log dir. Substitute:
  `build.sh` and `preflight-check.sh` create `./utils/logger/logs` host-side so
  Docker never creates the bind source root-owned. `/opt/run-logs/hhm_rpp_siemens`
  is pre-created `svc:docker 2775` on the host.
- `index.js` references a `DESIGN.md` (run_outcome/v1 contract) that was never
  committed to this repo. The contract's authority is the comments in `index.js`
  itself; ops-dashboard and incident-engine consume the exit codes and the
  `run_outcome` event — **never regress to exit-0-on-failure, and never reshape
  event 0's `note.argv`** (ops-dashboard derives the job label from
  `verbose_log->0->'note'->'argv'->>2`).
- Museum code retained pending post-cutover cleanup (deferred by decision, needs
  per-item sign-off): `utils/vpn/`, `utils/config-processor/`, `utils/units/`,
  non-siemens SQL under `utils/db/sql/`, `redis/redisHelpers.js` `dp:queue` +
  rmmu helpers (no callers), `pm2` dependency, `jobs/win_7/` (no `win_7`
  systems configured), `tooling/gzip_file.js`. Same pile: the MRI/CT job files
  carry raw `console.log` debug dumps (sample rows, `mappedData`) that bypass
  `LOGGER_MODE` and land in the cron `.out` files — harmless because those are
  bounded single-`>` overwrites, but they are noise, not the run record.

## Running

```bash
bash preflight-check.sh          # expect ZERO warnings
bash build.sh                    # deps in-tree + dev log dir + image check

# Development — from the dev tree (~/apps/hhm_rpp_siemens), as yourself
RUN_USER=<you> docker compose run --rm app_tools node index.js SIEMENS_CT   # or SIEMENS_MRI / SIEMENS_CV

# Production — from the release copy, RUN_USER omitted (entrypoint defaults to svc)
cd /opt/apps/hhm_rpp_siemens && docker compose run --rm app_tools node index.js SIEMENS_CT

# Release
bash build-release.sh            # refuses on a dirty tree; stamps RELEASE_SHA + RELEASE_AT

# Tests (the host has no node; no DB/Redis/network needed)
docker run --rm --network none -v "$PWD":/w:ro -w /w node:26-trixie node --test \
  build-release.test.js utils/logger/log.test.js \
  processing/siemens_cv/parse_app_event_log.test.js jobs/win_10/siemens_cv_app_event.test.js
```

`RELEASE_SHA` and `RELEASE_AT` (UTC, `YYYY-MM-DDTHH:MM:SSZ`, for the orchestrator's
release-drift view) are injected into the **deployed** `.env` by `build-release.sh` —
never set them by hand; dev runs log `dev-tree` and a dev `.env` has neither.
`preflight-check.sh` warns (from either copy) when the release has `RELEASE_SHA` but no
or a malformed `RELEASE_AT` — a release cut before the stamp existed needs re-releasing.

Run logs: dev → `./utils/logger/logs/`, release → `/opt/run-logs/hhm_rpp_siemens/`
(`<app>-log.<USER_ID>.<New York stamp>.json`; read with `cat`, never open in an editor).
Steady-state runs carry one WARN per already-current system (`End of new data`) —
judge health by *which* warnings appear, not whether any did.

## Environment / secrets

- `.env` is gitignored; `.env.example` is the tracked record of required keys.
- PostgreSQL: the app connects as its own role `hhm_rpp_siemens_rw` (member of the
  shared group `apps_rw`, not a superuser; server runbook 4.0.4). Its password lives in
  root-only `/root/hhm_rpp_siemens_rw_pw`. `pg_manage_v2/db/roles/apply-app-role.sh
  hhm_rpp_siemens` writes `PGUSER`/`PGPASSWORD` into the clone's `.env` (`--rotate`
  for a new password, `--rollback` to go back to `postgres`); `build-release.sh`
  carries them to `/opt/apps/hhm_rpp_siemens/.env`. Never paste the password by hand.
- Redis: the password is in root-only `/opt/resources/secrets/redis_auth.conf` and is
  pasted into the clone's `.env` by hand. There is no rotation script on the dev
  server; after any secret change, update the clone and release so both copies match.
