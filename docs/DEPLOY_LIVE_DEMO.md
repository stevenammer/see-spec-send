# Deploy the live lane (runbook for the owner's assistant)

Status: **built and tested locally with stand-in providers. Not deployed. No real provider call has been made.** This turns the hosted demo from canned replies into real ones: Gemini (through the owner's Vertex express-mode key) builds tries inside the network-less container builder, and writes Effort replies and SPEC drafts. The money is capped by the metering gateway, not by hope.

This lane is invite-only by default. To let anyone who finds the address play, with per-visitor and per-network spending limits, see [OPEN_DEMO.md](OPEN_DEMO.md); everything below stays true for it, and invites keep working beside it.

Read [HOSTED_DEMO.md](HOSTED_DEMO.md) first for the fixture demo this extends. Everything here assumes that demo is already running on the Oracle VM through the quick tunnel (`SSS_MODE=quicktunnel`).

## What you get

| Piece | Where it runs | Holds the key? |
| --- | --- | --- |
| Web app, invite sign-in, banner | container `app` (compose.live.yaml) | No. No provider flag, no `--fixture`, no `--enable-effort`. |
| Quick tunnel (app) | container `cloudflared` (same container as the fixture stack, same address) | No |
| Quick tunnel (tries) | container `cloudflared-bundle`, a second quick tunnel with its own random host, fronting only the bundle listener (port 8081) | No |
| Metering gateway plus Effort and SPEC-draft answers | host unit `sss-live-gateway` | **Yes, the only one** (`/etc/see-spec-send/gateway.env`, root-owned, mode 0600) |
| Container builder worker | host unit `sss-live-worker` | No. It talks to the gateway through a Unix socket and starts builder containers with `--network none`. |
| Watchdog and ledger guard | host unit `sss-live-watchdog` | No |

Caps, all enforced by the gateway inside one SQLite transaction before any provider call:

| Cap | Value | Notes |
| --- | --- | --- |
| Global day cap | **$15.00 per UTC day**, hard | `live-profile.js` refuses a larger number. It counts worst-case holds, not just settled spend. |
| Lifetime cap | $100.00 by default, `--lifetime-usd` to change | The owner should pick the real number. Survives every daily reset. |
| Per person per day | **$2.00** by default, `--person-usd` to change | Across every lane: builder tries (charged to whoever posted the item), Effort, Quest, analysis. |
| Per run | 3 calls and 72,000 tokens (a try plus its repair fit even at the 24 KB input ceiling) | Plus the approval's own dollar cap, which a leader sets. |
| Per call | 24 KB in, 8,192 tokens out, 25 second timeout. The builder asks for 8,192 (worker unit `--builder-max-output 8192`); at $2.50 per million that is at most about $0.02 a call. At 1,024 the real model was cut off mid-CSS on the try and the repair. | Timeout is under the 30 second build deadline. |
| Effort lane (existing, unchanged) | 10 on-demand calls per person per day, 30 per item, $0.10 per person | Applies on top. |
| Concurrency | 2 | The VM has 2 cores. |

Model: `gemini-3.5-flash-lite`, priced at $0.30 in and $2.50 out per million tokens (the November 22, 2026 list rate already in `vertex.provider.example.json`). Both are configuration (`live-profile.js apply --model ID --price-in N --price-out N`), not code. If a cheaper capable model exists by the time you deploy, change those three values together and re-run `verify`. Never change the model without the price: the gateway refuses a model it has no price for.

"15 a day for each site" is read as: this site's gateway has its own $15 day cap, separate from any other site's.

## Assumptions (check them, they change commands)

1. The VM is Ubuntu on aarch64, `sudo` works, Docker (Compose v2, buildx) is installed, and `/opt/see-spec-send` is a git checkout of this repository.
2. The VM holds nothing else the owner cares about. The worker needs the Docker socket, which is root on that host ([ADMIN.md](ADMIN.md)).
3. Host Node 22 is not installed. The commands below put an official Node 22 tarball in `/opt/node`. If Node 22 is already there, skip step 2 and fix the unit paths.
4. The owner has approved: one tiny paid smoke call (step 9, a few cents at most), and the Vertex project having a budget alert.
5. Visitors are named reviewers with one-time invites. Nobody gets the leader role except the owner and the assistant.

## Steps

Run as a sudo-capable user on the VM. Nothing here prints the key.

### 1. Get the code

```sh
cd /opt/see-spec-send
git fetch origin
git checkout <the commit or branch the owner approved>
git log --oneline -1
```

### 2. Node 22 for the host units

```sh
cd /tmp
V=$(curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep -o 'node-v22[0-9.]*-linux-arm64.tar.xz' | head -n 1)
curl -fsSLO "https://nodejs.org/dist/latest-v22.x/$V"
curl -fsSL https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt | grep " $V\$" | sha256sum -c -
sudo mkdir -p /opt/node && sudo tar -xJf "$V" -C /opt/node --strip-components=1
/opt/node/bin/node -v        # must print v22.x
```

### 3. Service user and directories

```sh
sudo useradd --system --home-dir /var/lib/sss-live --shell /usr/sbin/nologin sss
sudo usermod -aG docker sss          # root-equivalent, see assumption 2
sudo install -d -m 0750 -o sss -g sss /var/lib/sss-live /var/lib/sss-live/builds /var/lib/sss-live/.docker
sudo install -d -m 0700 -o sss -g sss /var/lib/sss-live-run     # the gateway socket lives here
sudo install -d -m 0755 /etc/see-spec-send
id sss                               # note the uid and gid for demo.env
```

### 4. The key (once, typed or piped, never echoed)

```sh
sudo sh -c 'umask 077; : > /etc/see-spec-send/gateway.env; chown root:root /etc/see-spec-send/gateway.env'
read -rs -p "Vertex API key: " K; echo
printf 'VERTEX_API_KEY=%s\n' "$K" | sudo tee /etc/see-spec-send/gateway.env >/dev/null; unset K
sudo ls -l /etc/see-spec-send/gateway.env          # expect -rw------- root root
```

The owner keeps the key in a keyring and hands it over by whatever channel they choose. Do not put it in `demo.env`, a compose file, a command line argument, or a chat log.

### 5. Builder image on arm64

```sh
cd /opt/see-spec-send
docker pull "$(cat worker/builder-image.digest)"
sh deploy/hosted-demo/check-builder-arch.sh linux/arm64    # must end: builder image ok for linux/arm64
```

The pinned digest is a multi-architecture index that lists `linux/arm64/v8`, so no rebuild is needed (checked read-only on November 30, 2026). If the script ever prints FAIL, re-pin `worker/builder-image.digest` to a current multi-arch `node:22-alpine@sha256:...` digest, update `worker/builder-image.sbom.txt`, and run it again.

### 6. Build the app image (the live compose uses the same one)

```sh
cd /opt/see-spec-send/deploy/hosted-demo
./demo.sh build
```

### 7. Prove the cap before any real call (no network, no spend)

```sh
cd /opt/see-spec-send
/opt/node/bin/node scripts/prove-daily-cap.mjs | tail -25
```

It must end with every line `[PASS]` and exit 0. It runs the real gateway against a throwaway database with a stand-in model priced like a real one and shows: the $15.00 day cap holds across the builder, Quest, Effort and analysis lanes together; worst case is reserved before a call; parallel callers can't squeeze past it; and the real reset script keeps the exhausted day exhausted. Stop here if anything fails.

Then check the per-person cap the same way, with the deployed code:

```sh
/opt/node/bin/node --test test/live-profile.test.mjs 2>&1 | grep -E '^# (pass|fail)'
```

### 8. Create the live database and apply the profile

Edit `deploy/hosted-demo/demo.env` (keep the existing `SSS_ORIGIN` line; `demo.sh` rewrites it):

```
SSS_MODE=live
SSS_UID=<uid from `id sss`>
SSS_GID=<gid from `id sss`>
SSS_DATA_DIR=/var/lib/sss-live
```

Then:

```sh
cd /opt/see-spec-send/deploy/hosted-demo
./demo.sh init                                   # seeds /var/lib/sss-live/sss.db (made-up roster and stories)
./demo.sh live-profile apply --day-usd 15 --person-usd 2 --lifetime-usd 100
./demo.sh live-profile verify                    # must print: live profile ok
sudo -u sss env SSS_DB=/var/lib/sss-live/sss.db /opt/node/bin/node /opt/see-spec-send/cli.js gateway status | head -c 600
```

`apply` writes `/var/lib/sss-live/sss.providers.json` (owner-only, names the key variable, never holds the key). Its `--lifetime-usd` is the owner's decision; ask before launch.

### 9. Install and start the host units

```sh
cd /opt/see-spec-send/deploy/hosted-demo/systemd
sudo cp sss-live-gateway.service sss-live-worker.service sss-live-watchdog.service sss-live.target sss-live-backup.service sss-live-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo install -d -m 0750 -o sss -g sss /var/backups/sss-live
sudo systemctl disable --now sss-demo-backup.timer   # the fixture-era backup unit; it cannot write the live tools container's backup folder
sudo systemctl enable --now sss-live-backup.timer
sudo systemctl enable sss-live.target
sudo systemctl start sss-live-gateway
journalctl -u sss-live-gateway -n 20 --no-pager     # expect: provider=vertex-live; model=...; Effort enabled; Gateway listening
```

The gateway unit runs `live-profile.js verify` before it starts and refuses to start on a bad policy. The journal shows the model id and never the key.

**One paid smoke test, owner-approved, a few cents at most.** It makes exactly one call with a 1 token answer and prints its worst case first:

```sh
sudo bash -c 'set -a; . /etc/see-spec-send/gateway.env; set +a; cd /opt/see-spec-send; exec setpriv --reuid=sss --regid=sss --init-groups env SSS_DB=/var/lib/sss-live/sss.db /opt/node/bin/node cli.js provider test --name vertex-live --max-output 1'
```

If it prints an HTTP or auth error, stop and read [PROVIDERS.md](PROVIDERS.md#google-vertex-ai). Express mode needs the key's project to have the Vertex AI API enabled.

### 9a. The local privacy screen (default on for the live gateway)

The gateway unit sets `SSS_PRIVACY_SCREEN=on`, `SSS_PRIVACY_MODEL_URL=http://PRIVACY_MODEL_HOST:18089/v1` (replace `PRIVACY_MODEL_HOST` with the address of your model host; the Qwen3.5 4B llama-server on the Oracle VM, reached over Tailscale) and `SSS_PRIVACY_TIMEOUT_MS=20000`. Before any visitor text goes to the cloud model, it is checked there first. If the Oracle box is down or slow, the gateway holds the call with a clear message instead of sending it, so an outage shows up as "privacy screen unavailable", not as leaked text. With the screen on and no model URL, the gateway refuses to start.

Check it before going live (synthetic text only, no cloud call, no cost):

```sh
node scripts/eval-privacy.mjs --url http://PRIVACY_MODEL_HOST:18089/v1 --show-misses     # prints precision and recall per layer
curl -s -m 10 http://PRIVACY_MODEL_HOST:18089/v1/models | head -c 200                   # the model is up
```

Optional settings: `SSS_PRIVACY_MODEL_NAME` (default `qwen3.5-4b`), `SSS_PRIVACY_CONFIRM_FICTIONAL=on|off` (lets the author of held text confirm it is made up; on by default in the live profile, off elsewhere). To turn it off for a deployment set `SSS_PRIVACY_SCREEN=off`; that is the owner's call and removes the privacy filter. What it does and does not catch is in [PRIVACY_DATA_MAP.md](PRIVACY_DATA_MAP.md).

### 9b. The second quick tunnel (isolated tries)

`compose.live.yaml` starts a second `cloudflared` (`cloudflared-bundle`) next to the first, inside the same network namespace, pointed at the bundle listener on `localhost:8081`. It gets its own random `https://<words>.trycloudflare.com` host, which is its own browser origin. `demo.sh up` waits for both addresses, writes them into `demo.env` as `SSS_ORIGIN` and `SSS_BUNDLE_ORIGIN`, and starts the app with `--bundle-port 8081 --bundle-public-url $SSS_BUNDLE_ORIGIN`. If either address changes (a tunnel container restarted), `./demo.sh sync-origin` rewrites the line and recreates only the app. `./demo.sh url` prints both addresses; they are also saved to `tunnel-url.txt` and `bundle-url.txt`. Until the bundle address is known the app uses a `.invalid` placeholder, so no try frame can point at a wrong host.

The app refuses to start if the bundle address equals its own origin, is not a bare `https` origin, or is given without `--bundle-port`. Fixture mode (`compose.quicktunnel.yaml`) does not use any of this and is unchanged: its tries still come from the script-free artifact route.

### 10. Go live

```sh
cd /opt/see-spec-send/deploy/hosted-demo
./demo.sh up                         # recreates only the app; the tunnel and its address stay
./demo.sh url                        # two lines: the app address, then the bundle (try) address
./demo.sh kill status                # expect: clear
sudo systemctl status sss-live-worker sss-live-watchdog --no-pager | head -20
./demo.sh invite reviewer-ada        # one-time, named, 24 hours
```

Then do one end-to-end check as the owner: sign in with an invite, post a story, spec it, ask Effort (the reply must not be canned), have a leader approve a tiny build with a cap of `$0.25`, and watch the try appear. Check the spend:

```sh
sudo -u sss env SSS_DB=/var/lib/sss-live/sss.db /opt/node/bin/node /opt/see-spec-send/cli.js gateway status | head -c 1500
```

### 11. Daily life

| Need | Command (from `deploy/hosted-demo`) |
| --- | --- |
| New reviewer | `./demo.sh invite NAME` (add `leader` only for the owner and assistant) |
| Stop all spending now | `./demo.sh kill set` (also stops builder containers). `./demo.sh kill clear` to resume. |
| See spend | `gateway status` as in step 10; `gateway holds list` for calls with an unknown outcome |
| Free a stuck hold | `gateway holds release --id ID --reason TEXT` (add `--refund` only with evidence the provider did not run) |
| Logs | `journalctl -u sss-live-gateway -u sss-live-worker -u sss-live-watchdog -f` |
| Daily reset | automatic through `sss-demo-reset.timer`; in live mode `demo.sh reset` stops the three host units, swaps the database, carries the money ledger and the policy, and starts them again |

If the ledger guard fires it sets the kill latch, writes `ledger.guard.stop:REASON` to `worker_history`, and leaves it set. A daily reset carries a latch the guard set. Find out why before running `./demo.sh kill clear`.

## Roll back to fixture mode (one command)

```sh
cd /opt/see-spec-send/deploy/hosted-demo && ./demo.sh rollback-fixture
```

It stops `sss-live.target` first (so nothing can reach the provider), rewrites `SSS_MODE=quicktunnel` in `demo.env`, brings the fixture stack back (canned replies, fake worker, no provider), and re-reads the tunnel address. The tunnel container is not recreated, so the public address stays the same. The live database in `/var/lib/sss-live` and its ledger are left alone, so going live again the same day continues the same spend count. To go live again: set `SSS_MODE=live` in `demo.env` and run `./demo.sh up`.

To also take the key off the machine: `sudo systemctl disable sss-live.target && sudo shred -u /etc/see-spec-send/gateway.env`, then revoke the key in Google Cloud.

## ARM64

`worker/builder-image.digest` pins `node:22-alpine@sha256:1314fb30...`, a multi-arch index. Its manifest list includes `linux/amd64`, `linux/arm/v6`, `linux/arm/v7`, `linux/arm64/v8` and `linux/s390x` (read with `docker buildx imagetools inspect` on November 30, 2026 from an amd64 laptop). Docker on the VM selects the arm64 variant by itself. `deploy/hosted-demo/check-builder-arch.sh` repeats that check and, on an arm64 host, also runs the pinned image and compares `uname -m`. The builder container runs `node /builder/index.js` from the repository's own directory bind-mounted read-only, so no arm64-specific build step exists. The app image is built on the VM (`demo.sh build`), so it is arm64 too. What has not been run: the container builder on an actual arm64 host.

## Abuse protections reviewed

What is in place and where it is tested:

| Concern | Protection | Evidence |
| --- | --- | --- |
| Open sign-up | None exists unless the owner turns the open demo on ([OPEN_DEMO.md](OPEN_DEMO.md), off by default). Accounts come only from one-time invites made by `demo.sh invite NAME`, bound to that account name, expiring in 24 hours, revoked by the daily reset. With the open demo on, a visitor gets a private cast of made-up people, never a password account. | `test/auth.test.mjs`, `docs/HOSTED_DEMO.md` |
| Sign-up and login guessing | Token buckets: 5 burst, 1 per minute, per client address and per invite or account, for redeem, login and step-up. The address comes from the tunnel's `X-Forwarded-For` (the app trusts one loopback proxy only). | `app/auth.js`, `test/redteam-*.test.mjs` |
| One visitor burning the day | $2 per person per day across all lanes, enforced in the same transaction as the day cap. Builder tries are charged to the person who posted the item, so a leader who approves them is not the person billed. | `test/live-profile.test.mjs` |
| Many accounts burning the day | The $15 day cap and the lifetime cap are global and counted in worst-case holds. The invite supply is the real limit: each invite is named, one-time, and made by the owner. With the open demo on, the per-visitor and per-network shares and the hourly build limit sit under the day cap (rows 13 to 24 of [LIVE_LANE_ADVERSARIAL_REVIEW.md](LIVE_LANE_ADVERSARIAL_REVIEW.md)). | `scripts/prove-daily-cap.mjs` |
| Builder spend without a human | A try needs a leader to approve the spec with a dollar cap. Members cannot start a build. | `core/machine.js`, `test/exhaustive-rules.test.mjs` |
| Runaway agent loop | 3 calls and 40,000 tokens per run, one 1,024 token answer per build, a 30 second build deadline enforced inside the container, a 25 second model timeout. | `test/gateway-run-limits.test.mjs` |
| Prompt injection into a try | The builder sees only the approved lists. Output must pass a static-HTML validator: no scripts, no links, no event handlers, no remote loads. The corpus of 60 hostile strings runs through the builder, Effort, SPEC-draft, Quest and analysis prompts with a model that obeys them. | `test/injection-harness.test.mjs`, [PROMPT_INJECTION.md](PROMPT_INJECTION.md) |
| Secrets reachable from a try | The builder container has no network, a read-only root, no capabilities, 64 MB, 32 processes, and receives one run-scoped gateway token (valid 30 seconds, revoked when the run ends) plus a socket. The provider key is not in that container, not in the app container, and not in the worker's environment. `compose.live.yaml` contains no key and no `env_file`, and a test fails if one is added. | `test/container.test.mjs`, `test/live-profile.test.mjs` |
| Where a try is displayed | Model-built tries (single-file static pages and bundles) are served only from the isolated bundle origin, a second quick tunnel whose random trycloudflare host is a different browser origin from the app. The app asks the bundle listener for a signed per-artifact URL (`https://<bundle host>/<48 hex label>/`), and its artifact route returns 404 for model output, so a try is unreachable on the app origin. The bundle listener answers GET and HEAD only, serves a static try's `index.html` or the files of a validated bundle manifest, and sends `nosniff`, `no-store`, `no-referrer` and a CSP with no network access, and sets no cookies. The app's cookies and API are not reachable from that host. A static try keeps its no-script policy (`sandbox; default-src 'none'; script-src 'none'`) and is framed with `sandbox=""`. The two tunnels share no wildcard, so every try shares the one bundle origin; the unguessable label is the access control, as for any shared link. | `app/bundle-origin.js`, `app/http.js`, `test/bundle-origin.test.mjs`, `test/web-pages.test.mjs` |
| Gateway integrity | Every receipt is sealed. Any mismatch refuses admission, and the watchdog's `--ledger-guard` latches the kill switch if the ledger fails verification or any cap is exceeded. | `test/live-profile.test.mjs` |
| Visitors told the truth | The banner on every page says the text is sent to Google's Gemini model. | `test/live-profile.test.mjs` |

### Residual risks (plainly)

1. **The cap is the gateway's estimate, not Google's invoice.** It is exact for calls through the gateway and blind to anyone using the key elsewhere. A leaked key has no cap. Put a budget alert and, if available, a quota on the Vertex project, keep the key root-only, and rotate it after the demo period. The gateway cannot undo a charge for a call that was already sent.
2. **Express-mode price and thinking tokens.** If the model's real price is higher than the configured one, spend exceeds the estimate by that ratio. Thinking tokens are counted as output, and Flash-Lite runs with thinking off, but verify the first day's invoice against `gateway status`.
3. **The worker holds the Docker socket.** A bug in the worker is root on the VM. The VM must hold nothing else. The `sss` user is in the `docker` group by necessity.
4. **Held calls.** A model call that times out or reports no usage keeps its full worst-case hold against the $15 until an operator releases it. A flaky provider can strand part of the day's cap. That is the safe direction, and it is visible in `gateway holds list`.
5. **Detection lag.** The ledger guard and watchdog run every 15 seconds. A call already in flight when the latch is set can still complete and be charged.
6. **Rate limits live in memory.** They reset when the app restarts. The quick tunnel gives the app no network-layer allowlist (no Cloudflare Access), so anyone with the address can reach the sign-in page. They still need an invite to get further.
7. **Model-built pages are untrusted content.** A try can show misleading text or imagery inside its frame. Nothing runs in it and nothing leaves it, but a reviewer who is shown a misleading page can still be misled. Gemini's own safety filters are the only content filter.
8. **Prompt injection is tested with fakes.** The harness proves the product treats model output as untrusted at the authority, scope, citation and rendering boundaries. It does not prove Gemini ignores hostile text. No live provider test has been run.
9. **Visitor text goes to Google.** The banner says so, and the data is made up, but a visitor can still type something real. Do not invite anyone who might.
10. **Quest and analysis model lanes are not enabled.** They would need the key in the app process. The live profile leaves them off on purpose. The per-person cap would cover them if enabled later.
11. **Lifetime cap default of $100 is a placeholder** until the owner names a number.
12. **Quick tunnel address changes** whenever the tunnel container restarts, which breaks links already sent. `demo.sh` keeps it stable across mode switches and resets.
13. **Not verified on the real VM:** Docker on arm64 running the builder, Vertex express mode accepting this key and model, the systemd units' sandboxing options on the VM's systemd version, the latency of the model against the 25 second timeout.
