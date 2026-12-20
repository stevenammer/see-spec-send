# Choosing a problem in a shared See / Spec / Send room

A preference vote determines which problem the room discusses. The steward opens and closes the ballot, and each eligible participant gets one vote. Sending a spec for a build still requires an independent approver and an explicit cap. A person who can vote in the discussion may have a different role in approving the try or deciding whether it helped.

## What we changed

We started at `a8b4102` and built the preference ballot on an isolated rehearsal branch. It records the choices, votes and closed result separately from the build and spend records. Edits and closure check the current ballot revision so stale screens cannot silently overwrite newer choices or votes.

One builder owned the app change. A separate acceptance author checked ballot behavior and stale revisions before the final revision was accepted. Another worker owned the local launcher and fixture teardown. The integrator verified the work with the actual CLI, browser and container.

An initial full test run passed 1,145 assertions and failed 16 tests whose migration fixtures still assumed the earlier schema. The fix corrected how tests rewind the database and added an upgrade check from v26 with existing data and a backup. The corrected branch passed 1,162 tests, with zero skips. The sealed ballot acceptance, loopback check and nine container checks passed.

## What played

In a local browser, four simulated members joined, three members voted with keyboard controls and the 390 px viewport fit. The 2–1 tally survived a reload. The normal approval route led to a playable manually supplied artifact.

A later rehearsal ran a real local server, SQLite store and worker against a synthetic case. Parent and fork had separate approved spec versions and each produced its own playable fixture artifact. The fork started with no inherited spend authority or approval. Preference votes and comments started zero builds. The parent's first failure persisted through a reload and a fresh approval produced a successful retry.

The immediate fixture ran serially. A controlled 125 ms fixture delay let the worker keep both attempts active at once for 123.47 ms in one run. The delay measured scheduler behavior. Model compute and venue conditions were outside those measurements.

## Local rehearsal and rollback

Use a fresh SQLite file with the loopback app and a separate artifact port. The packaged v5 launcher reached sign-in on two isolated port pairs at once on both the baseline and the rehearsal revision in Node 22. It generated four private member invites per instance and exited cleanly on SIGINT and SIGTERM. Two fixture cases verified that missing sign-in output stops startup before the worker runs. A fresh archive extraction also reached sign-in using the documented steps. Keep generated credentials out of screenshots, logs shared outside the rehearsal and attendee exports.

Use the separate PR 33 offline quickstart if the rehearsal stops. One fixture run reached HELPS in 5.6 seconds and exercised the normal offline quickstart flow. That sample measures one run, and the quickstart leaves out the preference ballot. The public solo demo remains a separate guided example.

On rollback, stop the launcher and confirm both services exited. Keep the upgraded fixture database separate. Reopen the baseline with a fresh synthetic database or a verified pre-upgrade copy, then exercise sign-in, independent approval and playback. Verify the venue network, real guest devices, projector, separate human approver and export consent before an audience rehearsal.

In a simulated shared-address burst, five of six valid invites redeemed and the sixth was deferred by the normal address limit. Before doors open, join a small group on the venue network. Use hand votes for the full room until its arrival pattern has been tested. Project the closed tally from a dedicated member session. Participants' account names appear on contributions, so screen fictional examples privately before they enter the room.

The offline stage slides fit a 1280 × 720 browser viewport with arrow-key navigation. Their link to the fictional first-shift exercise worked with networking disabled. Verify the physical projector and the venue network during the dress rehearsal.
