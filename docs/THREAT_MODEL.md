# Threat model, slice 2

## F7 and F8 drafting and organizational evidence (2026-11-15)

## S4 separate-origin OpenCode bundles (2026-11-16)

An OpenCode bundle is model-built and untrusted. When `serve --bundle-port` is enabled, its validated files are served only from a signed, per-artifact subdomain of the configured bundle host suffix. That origin cannot read the app's cookies, API, or storage, and its CSP has no network connections. Bundle storage is isolated per bundle because every artifact has a different host label. The legacy artifact route remains script-free and is used when the separate server is not enabled.

This does not make the build trustworthy. Its script can change or navigate its own frame and draw anything on screen. Text a tester enters into a model-built page is visible to that page and must not be treated as private. The browser proof is `test/e2e/bundle-origin.e2e.mjs`.

The current steward may request a structured SPEC draft bound to the current SEE. The complete curated text is supplied; an oversized governing post fails visibly. Discussion and research stay labeled evidence. Drafting uses the existing gateway and spend caps, and only a matching draft job gets the larger output allowance. A changed SEE or steward prevents late draft publication. The model can append only a validated advisory comment; a person edits and publishes the SPEC separately.

Organizational investigation uses an explicitly selected question, objectives, constraints, work items and UTC period. Every package and pasted-answer review rechecks the signed-in person's existing workspace read access. No per-item visibility tiers are claimed: all enabled workspace people can currently read work posts. Private mentoring and private evidence never enter the packet, including sponsor-shared evidence. Frozen report bodies and artifact binaries are excluded and disclosed as missing coverage. No model vendor is called by this flow; copying a packet into another AI is a separate human action.

Answer review checks source snapshot, exact criteria and citation membership and requires alternatives, uncertainty and missingness. This cannot prove that a citation supports a claim or that a model's interpretation is accurate. Model text remains unverified, cannot create workflow events, and is rendered with text-only DOM operations. An English motive/personnel tripwire is a conservative additional check, not a semantic safety guarantee. There is no personnel scoring or action route. Corrections use new attributed work discussion and a fresh packet. Packages and answers are not persisted in a new analysis database.

Proof: `test/sliceF7-spec.test.mjs`, `test/sliceF8-evidence.test.mjs`, `test/sliceF8-http.test.mjs`, and the real browser journey. No real hosted-model output or deployment is claimed.

## F3 decision and erasure boundaries (2026-11-14)

Approve, return, and Not building bind the frozen spec and decision packet and require a written reason from an independent leader. Approval still requires a single-use password step-up. A browser cannot supply its own approval expiry: the server stamps the time window, and replay checks its duration. The worker checks the expiry before dispatch, during reconciliation, and before delivery. Historical decisions and their reviewed packets stay visible after a later revision or disposition. Decisions and original SEE records cannot be erased through product routes. Erasing another person's content requires a listed privacy/legal ground and a note, with an attributable tombstone.

Research adapters ship disconnected. The research route accepts no connector names, URLs, findings, or checked statuses from the client. Operator adapter output is data, never authority; failures record no verified result. OP estimates are explicitly unverified. No research provider is enabled by this release.

Proof: `test/sliceF3.test.mjs`, `test/sliceF3-http.test.mjs`, `test/sliceF3-worker.test.mjs`, `test/pagesF3.test.mjs`, and the real-browser Vision journey. The broader host administrator and trusted-import limits below still apply.

## Rules 2 stale authorization (2026-11-14)

A SEE revision after SEND is a stale-authorization boundary. The machine records the revision, stops active work, preserves the old approval as history, and prevents its artifact from reaching HELPS. HTTP rejects stale thread anchors and the worker retires an obsolete iteration. Ordinary comments and check-ins do not cross this boundary.

| Attack | Control | Proof |
| --- | --- | --- |
| Stolen database | Password, invite, session, and API tokens are digests | `auth rejects plaintext storage` |
| Reused invite | Digest, expiry, transactional single use | `parallel invite redemption` |
| Password guessing | Per-IP and per-account buckets plus exponential lockout | `login rate limit and lockout` |
| Account discovery | Same generic login reply; equal scrypt work is not implemented yet | `no user enumeration` |
| Session theft | HttpOnly, Secure, Strict cookie and rotation | `cookie attributes and session rotation` |
| Cross-site write | Origin or Referer and session CSRF nonce | `csrf cases` |
| Privilege spoofing | Server assigns person, core resolves authority | `client cannot send role or actor` |
| A browser forges a send, fork, steer, or Effort event | Dedicated server routes build those events from the signed-in person and current chain; generic events reject them | `F1 HTTP journey has server-built send, fork, and steer routes` |
| Registry edits rewrite history | Accepted events hash their authority snapshot | `authority snapshots preserve history` |
| Self-certification after a handoff | Past spec authors, stewards, and approvers cannot help | `spec authors and past stewards never become helpers` |
| Redaction corrupts replay | Erasure stores a replayable tombstone and receipt | `redacted critical bodies replay` |
| Approval replay | Five-minute, server-side, single-use step-up | `step-up required, stale, single use` |
| Parser abuse | JSON size limit and unsafe-key rejection | `oversized and malformed bodies` |
| Forged or stale integration intake | HMAC-SHA256 over timestamp and raw body, five-minute window, source-only secrets | `integration intake refuses forged, stale, and unknown sources` |
| Replayed integration intake | Exact repeats have a durable per-source receipt; changing the unsigned idempotency key bypasses it | `integration intake refuses forged, stale, and unknown sources` |
| Integration grants workflow authority | Source actors can only append a Seen receipt | `integration intake has no workflow authority` |
| Outbound delivery loses an event | Destination rows are created in the event transaction and redelivered from the durable outbox | `integration outbox retries, dead-letters, and survives a restart` |
| Comment rewrites history | Comments pin the current spec/artifact hash; changed versions render old anchors stale | `versioned comments become stale` |
| Self-reported evidence becomes fact | Source-linked records require a claim and an honesty kind; reports name their reporter | `versioned comments become stale` |
| Handoff restores self-certification | Leader-only handoff keeps all past stewards excluded from Helps | `check-ins cannot approve, vote, or weaken a stewardship handoff` |
| Builder escape or egress request | Default policy has no egress and fake sandbox kills on synthetic escape | `fake sandbox refuses escape and egress attempts and fires the emergency kill` |
| Builder reaches the internet or a host service | Docker `--network none`; only a mounted Unix socket reaches the local gateway | `test/container.acceptance.mjs` inspected container and egress probe |
| Builder changes the host or other runs | Read-only root and mounts, non-root UID, one writable `/out` mount | `test/container.acceptance.mjs` host-read and write probes |
| Builder consumes host resources forever | Dropped capabilities, no-new-privileges, PID, CPU, and memory limits; the deadline is also enforced inside the container | `test/container.acceptance.mjs` PID, memory and deadline probes |
| Draft silently spends or approves | Exact fixture preflight, explicit consent gate, and no machine command | `draft preflight is exact, fixture-only, labeled, and never sends without explicit approval` |
| Identity-provider login attacks | OpenID Connect sign-in ships and is tested against a stand-in provider and a reference provider in CI | Not tried against Entra, Okta or Google |

Not covered yet: multi-factor authenticators, email delivery, distributed rate limits,
external database checkpoints, recovery drills, encrypted backups, and
protection from a host administrator who can alter the database and application.
Identity-provider sign-in (OpenID Connect) ships, with a built-in verifier and CLI wiring. It is tested
against a stand-in provider and a reference provider, not yet against Entra, Okta or Google. The Postgres fake proves only a Store API contract;
See / Spec / Send is SQLite only and has no PostgreSQL driver or deployment path.
Trusted proxy: `serve --trusted-proxy` believes the rightmost `X-Forwarded-For` entry only when the socket
peer is loopback. Any other peer's forwarded header is ignored. A process on the same host can still spoof it,
so the host itself is trusted. Not built: cutting off an oversized request body mid-stream (it is refused,
but the connection is not dropped early).

## Historical audit findings

The B-list below records earlier audits, not a current claim that every listed gap remains open. Current behavior is described by the dated invariant sections and named tests. Rules-1 histories retain their original semantics; new conversation posts use rules 2. PostgreSQL remains unshipped. OpenID Connect sign-in has shipped (see STATUS.md).


- **B1:** The approval screen doesn't bind the displayed spec hash or sequence, so a spec can change immediately before approval.
- **B2:** Generic event input accepts unbounded unknown fields and can make history display a member as another actor.
- **B3:** Person, integration, and identity-provider IDs share a namespace, allowing collisions and takeover of non-person actors.
- **B4:** A spec author or former steward can hand off stewardship and then approve the item.
- **B5:** Quest model drafting bypasses the gateway, ledger, budgets, kill latch, and serve-time opt-in.
- **B6:** Gateway policy is fixture-only and unreleased timeout holds can permanently exhaust concurrency.
- **B7 (addressed, vendor run owed):** `worker --builder container` and `gateway serve --socket` start a model builder from the CLI. Verified with real Docker and a local mock model, not a hosted vendor.
- **B8:** Addressed in slice 19 (direct HTTPS, one loopback trusted proxy, HSTS with secure cookies, Compose behind a TLS front end). Root proof with real listeners and Docker is still owed.
- **B9:** There is no account disable, password reset/change, role lifecycle, or invite revocation workflow.
- **B10:** Known and unknown logins have unequal KDF work and unequal failure bookkeeping.
- **B11:** Password hashing cost is below the planned target and the common-password list is ineffective.
- **B12:** Members can create unbounded writes and reads because item, event, feed, and API limits are missing.
- **B13:** The worker repeatedly scans all items under a write lock and lock contention is not reported honestly.
- **B14:** Request, authentication, and administrative audit logs are missing, and secret redaction and command arguments can leak credentials.
- **B15:** Backup is a raw copy during writes and restore lacks integrity, manifest, latch, and meaningful drill checks.
- **B16:** Emergency stop can report success for a wrong database path and cannot directly stop a builder when the worker is down.
- **B17:** A dead or stuck webhook can repeatedly re-trigger the watchdog stop with no retry or drop recovery command.
- **B18:** Database upgrades have no versioned migration protocol, compatibility refusal, or pre-migration backup.
- **B19:** Integration secrets are plaintext in SQLite and command arguments, with no rotation, disable, or removal lifecycle.
- **B20:** Changing an unsigned idempotency header bypasses inbound replay protection.
- **B21:** Erasure exists only as a store method, not as an operator command or route.
- **B22:** Artifacts still share the app origin, so a hand-delivered try opened as a top-level page can still navigate. Model-built tries now get an allowlist parse and no script permission; the `Sec-Fetch-Dest` gate and `--artifact-origin` are not built yet.
- **B23:** Builder output may follow symlinks or be read without a size cap, and the output directory lacks a sticky bit.
- **B24 (mostly addressed):** The token is passed in docker's environment, not its arguments; it is still visible to `docker inspect`, which needs Docker access. Docker calls time out at 20 seconds and the deadline runs inside the container. The worker still needs the Docker socket (host root), and that is documented.
- **B25:** Provider and webhook egress can be DNS-rebound, the private-range check is incomplete, and provider files are not permission-checked.
- **B26 (historical, now closed):** When this was written the identity-provider seam was not shipped. OpenID Connect sign-in and its step-up path now ship; see STATUS.md for what has and hasn't been tried against real providers.
- **B27:** Postgres is not built: the seam uses SQLite-style behavior and there is no real driver, SQL path, or server proof.
- **B28:** CI does not run mutation checking or the listener smoke test.

One bug found while reviewing this slice: the same-origin check compared a string prefix, so
`https://localhost.evil.test` passed for an origin of `https://localhost`. It now compares
parsed origins, with a regression test and two mutants (`Origin check`, `Origin prefix match`).

## Second review (Nov 9)

A separate hostile review (a different AI, in its own sandbox, with a repro script for every claim) found four real issues. I re-ran every repro myself, then fixed them with tests and mutants:

| Finding | Fix | Proof |
| --- | --- | --- |
| Database and backups were world-readable (mode 0644) | Created owner-only (0600); backup refuses an existing target | `the database and its backups are private to the owner` |
| `verify` said "ok" for forged submission metadata and skipped orphaned events | The idempotency key is bound into the submission hash; `verify` lists every item with events or a cache row and checks the cache against a full replay | `verify catches forged submission metadata, orphaned events and cache drift` |
| Five failed logins from five other addresses locked the owner out | Lockout is per address with exponential backoff; account-wide guessing hits a high ceiling that expires on its own | two lockout tests |
| The in-memory rate limiter grew without bound | Idle buckets are pruned and the map has a hard cap | `the rate limiter forgets idle identities` |

I also found one the review missed: the first admin's initial password came from `Math.random()`. It now uses `crypto.randomBytes`, but it is not one-time because there is no password-change flow.

Still true by default: any signed-in person can read any item, because the product is built around an open feed. A post can be restricted to a group instead: an administrator creates groups on the command line and the post is made with an audience through the API (the post form has no field for it yet). Restricted work is then hidden from the feed, search and every route by read scope. See docs/AUDIT_2026-11-17.md for what was checked. A host administrator who can edit both the database and the code can still recompute the hash chain; the chain detects accidents and partial tampering, not a determined insider with full access.

## Slice 3, manual web path

Covered: sign-in, CSRF, and same-origin checks on each new write; role checks for approval and
delivery; step-up approval; a distinct-helper quorum; stale artifact refusal in the machine; 256 KB
artifact limit; escaped item text; strict page CSP; and artifact CSP plus an opaque-origin iframe.
The proof is `manual web path is authorized, escaped, sandboxed, and has strict pages`, alongside
the existing `csrf cases` and `step-up required, stale, single use` tests.

Proved in a real browser (`npm run test:e2e`, run outside any sandbox): four people sign in through the
real screens and drive one item to Helps and another to Shelved. The steward and the approver get no vote
button. Text like `<img onerror=...>` posted as a problem is shown as text and never runs, in the item
page and in the feed. Inside the try, reading the cookie and reaching the parent page both throw a
SecurityError, because the frame is sandboxed without `allow-same-origin`.

Not covered: the viewer is an opaque-origin iframe, not a separate hostname. There is no stored-XSS fuzz
corpus yet. Only one browser engine has been run.

What the browser test caught that the in-process tests missed: the web form did not send the CSRF token,
so posting a problem always failed in a real browser; the history showed a token hash instead of the
person who delivered the try; and the steward and approver could not even see the try.

## Continuation verification

New events bind their authority snapshot into the event hash. Old-format events retain
those old hashes; migration captures the then-current registry once. It cannot reconstruct
an actor's original historical authority or retrofit that proof into an old hash. Migration
refreshes the derived context cache atomically. Reopening after a later demotion preserves
the captured legacy snapshot. Hand-built old-schema tests cover both behaviors.

Redaction now seals the replacement body's checksum into the erasure receipt. An erased
flag without that receipt fails verification, as does a changed structural tombstone.
Only known machine fields survive; unknown metadata is discarded, and known free-text
fields become placeholders. The event identities, actor IDs and structural references
remain. This is redaction of an event body, not removal of a person's entire identity.

The independent continuation reproduced four additional failures before fixing them:
legacy snapshots changed on reopen, old caches no longer matched replay, an unreceipted
erased flag bypassed verification, and unknown personal metadata survived erasure.
The full suite passes 52 tests. The four-person browser walkthrough passes after the fixes.
Eleven changed-control mutations are independently killed: the six peer-review controls,
two legacy migration controls, two redaction controls and the helper-vote view.
The past-author handoff view has a permanent regression in addition to the core refusal.
The writer stress test still uses120 real processes, with at most 4 in flight to avoid
loading 120 runtimes into a small machine. The full 49-mutation campaign was not rerun
in this continuation.

## Vision Quest (no model)

| Attack | Control | Proof |
| --- | --- | --- |
| A session acts for someone else | The server takes the person from the session, and the quest must name that same person | `authority: a quest can only post what its signed-in person could post by hand` |
| A session skips a step, approves, delivers or helps | A quest is accepted only on item creation and only as a `checked` event; every other route refuses it | `authority: a quest can only post what its signed-in person could post by hand` |
| A client sends its own recommendation or memo | The server derives the event again from the transcript and ignores everything else | `quest creation is explicit, signed-in, CSRF guarded and server-derived` |
| Typed text runs as script on the item page or the guide | Every typed value is escaped on the page, and the guide uses `textContent` | `stored Vision Quest text is escaped on every page that shows it` |
| Oversized or malformed input | At most 2000 characters a field, 120 turns and 120,000 bytes; unknown keys, steps and options are refused before any write | `limits: oversized or malformed quests are refused with no write` |
| Another person reads or resumes a draft | Drafts are keyed by the signed-in ID and refuse a file written for another ID | `drafts: a half-finished draft survives a restart and is private to its author` |
| A draft changes without notice | Revisions are read back and hash-checked before the pointer moves; stale tabs are refused | `save-first immutable revisions survive failed writes and stale tab conflict` |
| The guide sends data somewhere | No model and no network call in the shared code; the page only calls the app's own two routes | `no model and no network: the session code makes no outbound request` |
| A retry creates a duplicate item | Canonical owner-bound item identity returns the existing item, after validation | `quest retries are canonical, simultaneous and durable, and cannot borrow another owner` |
| A conversation is exposed through shared history | Server stores only its derived memo and proposed spec; raw turns are not in events or exports | `posted output contains only the derived memo and proposed spec, never turns or private challenges` |
| A safety concern gets ordinary analysis | A keyword screen stops the guide and refuses posting, and it stays stopped through corrections | `safety stays stopped through correction, pending text, export and restore` |

Not covered: drafts live unencrypted in the browser's local storage, so anyone with the
same browser profile can read them with its developer tools. The keyword screen only
catches the words it lists. A hash check detects changed bytes, not a rewritten and
rehashed file. Shared items contain the derived memo (including selected reported
answers), not the raw conversation. The server receives raw answers transiently to
validate and derive the memo. Existing imported raw records are not rewritten.
Canonical owner-bound retry identity prevents a repeated quest from making another
item. History and posted receipts live in browser storage and do not encrypt drafts.
Sign-out clearing and posting a shelved record for a KILL remain follow-ups. See
VISION_QUEST.md.

## Slice 5, local fake worker

| Attack | Control | Proof |
| --- | --- | --- |
| Two workers start the same approval | Unique run identity and serialized start with idempotent adapter | `two real workers race` |
| Worker dies during a run | Durable identity and adapter recovery | `worker SIGKILL mid-run`, `crash inside adapter start` |
| Late or repeated output | Atomic artifact and event receipt, delivery flag, current approval check | `worker delivers once`, `spec replacement and new approval` |
| Old token claims a fresh approval | Managed token bound to its original approval and spec | `spec replacement and new approval` |
| Token crosses items or grants itself person authority | Item scope and unchanged machine roles | `worker delivers once`, `spec replacement and new approval` |
| Stop response disappears | Stop intent commits before adapter call and retries until terminal | `exit effects persist stop intent` |
| Emergency stop lost at restart | Separate file latch, database latch, durable stop intent | `kill blocks starts and all delivery` |
| Latch read fails | Fail closed except a missing file | `independent latch alone and unreadable latch` |
| Stopped adapter restarts | Stable ID, stop tombstone, no restart after clear | `fake adapter conformance`, `kill blocks starts and all delivery` |

The fake builder is tested in process. The container builder is tested with real Docker
(`npm run test:container`): escape probes, resource limits, a deadline that kills a build with
no worker watching, and the whole path through the command line against a local mock model.
No hosted model vendor has been called. A broken adapter is bounded by the in-container deadline. Worker polling asks for stop; the delivery and charge gates don't wait
for that response. Accepted historical tries stay visible after kill.

The kill file blocks even if the database update fails. The CLI still needs a readable
SQLite database to initialize, so an operator facing a broken database must create the
adjacent latch file directly. A host owner can remove both latches or alter worker rows.
Global control history isn't hash sealed. Worker rows and fake jobs aren't replayed
from item events or checked by `verify`. JSONL export isn't a worker restore format.


## Slice 6, local metering gateway

The real localhost HTTP endpoint uses a separate digest-only capability registry,
not person sessions or generic item tokens. It binds item, run, original approval,
spec and expiry. Atomic worst-case reservations include conservative fixture input
bytes, fixed framing and maximum output tokens before the mock provider sees a
request. Original approval caps combine legacy charges and ledger receipts;
operator global/day/concurrency limits cover gateway requests.

The proof in `test/gateway.test.mjs` uses 100 simultaneous real HTTP requests with
one cent left, plus two actual database writer processes. It also covers duplicate
payloads, late settlement across new approval/kill/day, restart ambiguity,
malicious usage/limits, revocation/expiry, capability isolation and partial receipt
corruption. Unknown usage remains a worst-case hold with its concurrency slot.
There is no blind refund or retry of uncertain work. The rate/policy/cap and
payload hash stay in the durable original receipt.

This proves a local mock boundary. It doesn't certify third-party financial caps,
external provider pricing, provider tokenization, sandbox egress or process kill.
The adapter never receives the bearer credential; errors are generic at the HTTP
boundary and provider exceptions aren't returned or logged. A host administrator
can still rewrite checksums, counts and database rows. See GATEWAY.md for exact
limits, recovery behavior and remaining external-provider work.

## Artifact origin audit (real Chrome)

`npm run test:artifact-origin` (set `PLAYWRIGHT_DIR`) delivers a hostile page through the real server and opens it in Chrome as a signed-in person. The page tries to read the parent DOM, the top DOM, the session cookie, local storage, the app API with credentials, a second origin by fetch and by image, top-level navigation, a popup, and a form post to the top page. All are blocked, the top page URL does not change, and a second local listener sees zero requests. Weakening the sandbox (adding `allow-same-origin`, dropping the CSP `sandbox`) makes the test fail on the parent-DOM read. The artifact is still served from the app origin, protected by the opaque sandbox origin rather than a separate host. A separate artifact host remains advisable before real deployment, and this test is not a substitute for one.

- **B22 (partly closed):** Artifacts are served only to a sandboxed iframe (`Sec-Fetch-Dest: iframe`). The optional second-hostname mode (`--artifact-origin`) is not built: a second host can't carry the session cookie, so it needs a per-view capability token, which isn't designed yet. Browser proof (`test:artifact-origin` in real Chrome) is still owed.

## F6 private mentoring boundary

Mentoring tables are separate from work events and derived search/contribution tables. Both participants explicitly opt in; only the invited mentor accepts. Reads bind the participant identities, with no leader override. PRIVATE evidence is owner-only. Mentor sharing binds the specific mentor, and sponsor sharing binds one explicitly named person. Revocation removes that person's future application access. Opting out closes relationships and revokes owned shares. Neither revocation nor source erasure promises to undo copies already read or older backups. A host administrator who can read the SQLite database remains trusted.

The local preview is a separate fixture database, bound to loopback. Its account access file and data directory are private. It never enables a hosted provider. Current public-demo labels distinguish real machine rules from fixture AI/build output.

## Local privacy screen (2026-11-30)

**Risk:** a visitor or employee pastes something private (a customer's account, a card number, an HR detail, a key) and the gateway forwards it to a cloud model. **Control:** a local privacy screen on the gateway host checks the text before any provider call, and holds it if it looks private. It covers Effort replies, SPEC drafts, Vision Quest and analysis calls, the chat, Anthropic and Responses proxy endpoints, and builder prompts. It is on by default for the live demo and off elsewhere (`SSS_PRIVACY_SCREEN`). Details and settings: [PRIVACY_DATA_MAP.md](PRIVACY_DATA_MAP.md) and [DEPLOY_LIVE_DEMO.md](DEPLOY_LIVE_DEMO.md).

| Attack or failure | Control | Proof |
| --- | --- | --- |
| Card, SSN, phone, email, address, key, bank or birth date text reaches a provider | Deterministic detectors run first and hold without asking any model | `format detectors`, `a format hit holds without asking the model at all` |
| Private information described in words (customer accounts, financials, HR, unreleased plans, credentials, confidential content) | A local model returns a strict JSON verdict with exact spans; anything off-contract is a hold | `model verdicts`, `the model layer holds judgment calls` |
| A format-clean post is later recognized as private by the local model | The post-save check quarantines the item, shows its text only to its author and administrators, blocks model prompts containing it, and logs category plus time only | `post-save model finding quarantines an accepted item` |
| The local model is down, slow, wrong or deaf to the abort signal | Fail closed: nothing is sent, the person gets a plain message, the call is not charged | `fail closed` tests |
| A held call still costs money or leaves a receipt | The check runs before the ledger reserves | `gateways hold before anything is reserved or charged` |
| A leader overrides someone else's hold | Only the author can confirm text as made up, and never a card, SSN, key, bank number or credential | `made-up confirmation` |
| The log becomes a second copy of the private text | Logs hold categories and counts only; hold responses carry masked previews | `logs carry categories and counts` |
| A new lane calls a provider without the screen | The screen wraps the provider object itself (`providerFor`), and the gateways check it before reserving | `providerFor wraps only when the screen is on` |

**Measured on the labeled synthetic set (87 items: 25 with a format secret, 22 private by judgment, 40 plain or tricky negatives).** (The published `eval/privacy-set.json` has 86 items: it omits one fake Stripe-format live key, item f14, because GitHub push protection blocks live-format keys even when fake. The numbers below were measured on all 87.) Command: `node scripts/eval-privacy.mjs --url http://PRIVACY_MODEL_HOST:18089/v1 --show-misses`. Run on 2026-11-30 against the real Qwen3.5 4B on the Oracle box:

| Layer | Precision | Recall |
| --- | --- | --- |
| Deterministic layer, against format secrets | 0.962 (1 false alarm) | 1.0 (25 of 25) |
| Model layer, against judgment cases | 1.0 | 1.0 (22 of 22) |
| Model layer on the format items | 1.0 | 0.72 (18 of 25), so it is not a substitute for the formats |
| Combined screen | 0.979 | 1.0 (47 of 47) |

How much to trust those numbers: the same author wrote the set and the detectors. It is small, mostly blatant, and written alongside the detectors, so these figures show the machinery works and the obvious cases are caught. They are not an estimate of real-world recall. The one false alarm is a placeholder street address ("123 Main Street" in an example), which the street detector cannot tell from a real one. Without a model (the default test run uses a keyword stub, labeled as such) the harness checks only the plumbing.

**Does not catch, and the owner should know:**
- A 4B model is a filter, not a guarantee. It can miss unusual phrasings, details buried in long text, and text written to talk it down. It can also hold harmless text.
- The deterministic layer is the hard floor and is a guarantee only for its formats. A person's name, a company name, a street written without a street word, an unlabeled number, a birth date without a birth word, and private facts about a named person all pass it.
- Reserved fiction passes on purpose: example.com style email domains and the 555-01xx phone block. A real address or number made to look like those would pass.
- The operator's own system prompts are not screened, and text a model returns is not screened (only what goes out).
- "Confirm it is made up" is the author's word. It exists for the fictional demo and is off outside the live profile unless enabled.
- The deterministic floor prevents matched formats from being stored. A later model finding can quarantine an already saved item, but a local model can miss private wording before it flags it. The model is a filter, not proof of safety.
