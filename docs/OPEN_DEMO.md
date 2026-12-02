# Open demo (anyone who finds it can play, with limits)

Status: **running live since December 1, 2026** on the Oracle VM with the real Vertex model (Gemini 3.8 Flash), behind a temporary tunnel whose address changes on restart, so it isn't printed here. Checked by hand that day: a stranger's full run (post, spec, a leader's approval, a real build, two votes) worked, and a made-up card number was refused at Post from a phone. The privacy screen runs rules only on the live demo; its local-model layer is off because the small model on that box takes over 60 seconds per check. It sits on the live lane in [DEPLOY_LIVE_DEMO.md](DEPLOY_LIVE_DEMO.md) and changes nothing for fixture mode.

The owner's request: "I wanted the demo to be open with a limit. I don't want to have to invite people, I want people to be able to play with them if they find it and want to."

## What a visitor gets

Open the address. The sign-in page leads with a box: **Start the demo**. One click, no email, no password. It says before the click what happens to what you type (sent to Google's Gemini model; the person who runs the demo can read it), that spending is capped, and that everything is wiped at 00:00 UTC.

The visitor then plays the whole loop on a private copy of the demo:

1. **See.** Post a problem, or read the four made-up stories already in the feed.
2. **Spec.** Ask for a SPEC draft (a real Gemini call through the metering gateway) and edit it.
3. **Send, then approve.** The visitor's own seat ("You") wrote the work, so the product refuses to let it approve. They take **Jose's** seat (a leader who did not write it), press the approve button, and a real build starts.
4. **Try.** The model builds a small static page, served from the isolated bundle origin as before.
5. **It helps.** They take **Cleo's** and **Priya's** seats (members who did not shape the work) and say whether it helped. The approver sets how many votes are needed; with two, the second closes it as "helps".

Before any SEE, SPEC field, comment, reply, title, or other text field is stored, the demo runs the local deterministic privacy screen. A match is not saved and the form keeps the person's text for editing. The message names only the matched category and a masked preview. Card numbers, SSNs, keys, and bank numbers must be edited out. In the fictional demo, the author can confirm an email, phone, or address is made up, and that confirmation lasts ten minutes for that exact text only. After an accepted post, the local model runs separately. It never delays posting. If it flags the post, the item is held for a privacy check: only its author and administrators can read its text, other seats see the held message, and no cloud model receives it. The author can edit, or for an allowed fictional false alarm confirm it is made up. If the model is unavailable, the item stays visible as not yet AI-checked and is retried; cloud work waits under the default blocking policy.

## How a lone visitor keeps the product's rule honest

The rule that matters is in `core/machine.js`: the person who wrote the work cannot approve it, and nobody who shaped it (steward, spec author, approver) can vote that it helped. This build does not touch it. It gives each visitor their own cast so the rule has people to apply to.

- **A private cast of seven.** Pressing the button creates `you`, plus the invented roster (`jose` and `omar` are leaders; `cleo`, `priya`, `wren`, `dara` are members), named `<seat>.<tag>` with a random tag. They are ordinary people in the ordinary tables. No password exists for any of them (`users` stays empty), so nobody can sign in as one of them from the sign-in page.
- **A private copy of the four stories.** The same stories as the shared demo (`seedStories` in `deploy/hosted-demo/seed.js`, which the shared seed also uses), restricted to the visitor's own group. Visitor A cannot read, list, comment on or even confirm the existence of visitor B's work; the shared demo's open items are not readable by a visitor either.
- **A seat bar on every page.** "Demo only. You are sitting in the seat of Jose, a leader..." with buttons for the other six seats. Changing seat ends the old session and starts one as the new person, inside the visitor's own cast only. Each action is a real event by a real (made-up) actor, so the audit trail shows who did what. Nothing is faked: the visitor has to take the approver's seat to approve and a member's seat to vote, and the refusal when they try as the author is the real one.
- **Approval step-up is a click.** Approving normally needs a fresh password (or single sign-on). Seats have no password, so for open-demo sessions only, the confirmation is the button itself, still once, still five minutes, still consumed on use (`Auth.demoStepup`). A password session cannot use it.

This is the simplest design that keeps the rule meaningful. The alternatives were rejected on purpose: auto-voting personas (fake votes), one shared sandbox for everyone (visitors would read and change each other's work, and one hostile post would be everyone's problem), or a separate database per visitor (needs a second gateway, ledger and worker per visitor, and the money ledger must be one).

## Limits

The $15 per UTC day cap stays the hard ceiling over everything, and the lifetime cap still counts. These sit under it. All of them are numbers in the sealed gateway policy (set by `live-profile.js apply --open yes`, carried across the daily reset, checked by `verify`). The server **refuses to start** with the open demo on and any of them missing.

| Limit | Proposed | Enforced where |
| --- | --- | --- |
| Spend per visitor per day (all seven seats together, every lane) | **$0.50** (`visitor_day_micros`) | The gateway ledger, in the same transaction as the other caps, in the builder, Effort, Quest and analysis lanes. Builder spend is billed to whoever posted the item, not to the leader seat that approved it. |
| Spend per network per day (everyone behind one address) | **$1.50** (`network_day_micros`) | The same place. Starting a new session, taking a new seat or clearing cookies does not reset it. |
| Builds per visitor per day | **3** | At approval, before the step-up is spent. |
| Builds per network per day | **6** | Same. |
| Builds per hour, everyone | **15** | Same. |
| New visitors per day, everyone | **300** | At "Start the demo". Bounds database growth and seeding work. |
| New visitors per network per day | **6**, and a burst of 5 then one a minute from one address | Same. |

Sizing: one full loop (a SPEC draft, a few Effort replies, one build) is about 5 to 10 cents at the live profile, so $0.50 lets a visitor do it several times. $1.50 is three visitors' worth behind one address. The worst-case hold for one builder call is about $0.028, and a build is refused up front unless that much room is left in the visitor's and the network's own shares (30,000 micro-dollars, `ROOM_MICROS`).

**The network is the visitor's address as the proxy saw it.** `clientAddress` takes the rightmost `X-Forwarded-For` entry, believed only from a loopback peer (the one `cloudflared` hop), exactly as sign-in lockout does; a header the client invents is ignored. An IPv4 address counts as is, an IPv6 address by its /64 (one household or phone, not one address in a block anyone can rotate through), and an IPv4-mapped IPv6 address as its IPv4. Only a salted hash is stored, in a table that is wiped at midnight. Visitors behind a shared address (an office, a school, a carrier gateway) share one $1.50 and one set of six visitors, and will see the demo rest sooner. That is the price of not being able to tell them apart without asking who they are.

**Returning visitors.** A second cookie (`sss-visitor`, `HttpOnly`, one day) brings a visitor back to their own cast after their session idles out, without using up another slot. Clearing it makes them a new visitor, who counts against their network.

## When a cap is hit: the demo is resting

Nothing here shows an error to someone who did nothing wrong. When the day's budget, the visitor's share, the network's share, a build limit or the kill latch is reached:

- The sign-in page swaps the button for "The demo is resting... come back tomorrow: it wakes at 00:00 UTC."
- A visitor already playing gets a banner on every page saying the same, and can still read and move around what they made.
- An approval that would exceed a limit is refused **before** the step-up is spent, with that sentence (HTTP 429, `code: demo_resting`).
- An AI refusal in the middle of a job shows the same sentence on the item page instead of an internal reason.

## Notices

The yellow banner on every page reads: "Open demo: made-up data, wiped every day at 00:00 UTC. What you type is sent to Google's Gemini model to write replies and tries, and the person who runs this demo can read it. Spending is capped for each visitor and each network; when it runs out the demo rests until the next day. Don't type real information." The sign-in box repeats the three facts next to the button.

## What is allowed for a visitor

Only the story pages and the calls the loop needs (`OpenDemo.allowed`): the feed, new item, item and spec pages, the item API (list, read, events, spec-draft, send, updates, artifact), step-up, sign-out and the seat change. Everything else is refused with 403, including in a leader's seat: admin and its API, metrics, mentoring, search and knowledge, Investigate, Quest, outside research (a network fetch), forks, renewals, erasure, handoff, integrations, and password changes. A visitor's `POST /api/items` is rewritten to carry only the text and their own group as its audience, whatever they send.

## Turning it on (owner steps; nothing here is done)

1. The live lane is already deployed per [DEPLOY_LIVE_DEMO.md](DEPLOY_LIVE_DEMO.md), and `verify` passes.
2. `./demo.sh live-profile apply --open yes` (add `--visitor-usd`, `--network-usd`, `--builds-per-hour`, `--visitor-builds`, `--network-builds`, `--visitors-per-day`, `--visitors-per-network` to change a number). **`apply` replaces the policy**: re-pass `--day-usd`, `--lifetime-usd`, `--person-usd` and `--model` if you changed them from the defaults. Then `SSS_DEMO_OPEN=1 ./demo.sh live-profile verify`.
3. Put `SSS_DEMO_OPEN=1` in `demo.env` and `./demo.sh up`. Invites keep working beside it (`./demo.sh invite NAME`; `/redeem`). The app prints "Open demo is on".
4. Run the two-network test in [HOSTED_DEMO.md](HOSTED_DEMO.md) first, using the open button instead of an invite: the open door is only as good as the address it sees. If every visitor shares one address, one visitor's $1.50 is everyone's, and the demo will rest almost at once; that fails safe but is useless.
5. To close the door: remove `SSS_DEMO_OPEN=1` from `demo.env` and `./demo.sh up`, or `./demo.sh kill set` (the demo rests at once). `./demo.sh rollback-fixture` still goes back to the canned demo.

## Daily wipe and the ledger

Unchanged. The reset replaces the database (people, casts, stories, sessions, visitors, build counts), and carries the whole gateway ledger and policy, including these limits. A forced mid-day reset still sets the kill latch. Visitor and network totals are per UTC day, so yesterday's spend never counts toward today's share, while it still counts toward the lifetime cap.

## Proof

- `test/open-demo.test.mjs`: the visitor flow end to end (start, post, spec, send, author refused, approve in Jose's seat, tried, votes from Cleo and Priya, "helps"); isolation between visitors and from the shared stories; the allowlist; invites still working; fail-closed; cross-site start refused; spoofed forwarded address; IPv6 /64; resume cookie; every count limit; every dollar limit in all four lanes; builds gated before the step-up; resting states; notices; prompt injection into a post; the reset.
- `test/open-demo-profile.test.mjs`: the numbers, the cross-checks, `apply --open`, `verify`, the server refusing to start without the limits, the compose switch.
- `scripts/mutate-new.mjs`: 55 mutants named `open demo: ...`, each killed by one of those files.
- `node scripts/prove-daily-cap.mjs`, section 2h: through the real CLI policy and the real ledger, a visitor changing four seats is stopped at one share, a new session on the same network is stopped by the network share, a different network is untouched, Quest and analysis count toward it, and the $15 ceiling holds.

## Residual risks

See [LIVE_LANE_ADVERSARIAL_REVIEW.md](LIVE_LANE_ADVERSARIAL_REVIEW.md), rows 13 to 22, for abuse paths and what is still open. The short list: many real addresses can each spend a share, up to the $15 day cap; the 300 visitors a day limit can be used up by a determined crowd, which rests the demo for everyone; shared addresses are treated as one person; a live Gemini has not seen a hostile corpus; and an open door means strangers can type anything into a model the owner pays for, which no filter here tries to judge.
