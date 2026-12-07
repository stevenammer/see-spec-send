# See / Spec / Send

## A field guide to letting the people with the problem judge the fix

*AI-assisted editorial draft for Steven Ammer's public GitHub field-guide collection. Reporting cutoff is public commit [`f141434`](https://github.com/stevenammer/see-spec-send/tree/f14143464c77cd73d34b361bd69f44d64a30b9b7). This is an editorial account built from public source and documentation. It contains no employee pilot result, because the project hasn't had one.*

## 1. The button that didn't exist

The recorded server walkthrough has a small workplace problem and the ordinary human desire to declare victory five minutes before victory has arrived. It also has no Done button.

That last detail is the whole animal.

See / Spec / Send is a web application for turning a problem somebody actually feels into a bounded attempt to fix it. The sequence is plain. Someone posts a SEE. The group turns it into a SPEC. A leader approves a SEND with a limit. A small trial runs. The people doing the work decide whether it helped.

The recorded server walkthrough plays the sequence out with made-up names. Nick authors the spec. Jose approves it. Both then try to say the result helped. The server refuses each vote. A fabricated `done` event also gets refused. In this walkthrough, two eligible votes bring the item to HELPS. The walkthrough records the HTTP results and the state after each attempt. The sequence comes from a documented script and a test that fails if the refusals stop happening. [Watch it refuse](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/WATCH_IT_REFUSE.md)

It is the sort of rule that sounds friendly in a slide deck and gets mysteriously elastic around budget review. Here, the refusal lives in the state machine. The application is trying to settle an old workplace argument with a fairly hard answer. A try can be built or delivered by hand. The approver sets the voting threshold, and the operator controls who has an account. The machine enforces the vote rule within those choices.

That wager leaves a hard question for the people using the software. Will real workers use the system, return after the trial, and say what actually happened when their answer complicates somebody's plan? The repository says no real employee pilot has occurred. Keep that sentence in view. It's where the story is still waiting for its main character.

## 2. Three verbs, several locked doors

Start with the workflow. A SEE records the problem and what has already been checked. A SPEC records requirements and the sign that would count as help. A SEND asks for a small, approved try. The system keeps frozen stages, decision outcomes, forks, stewardship, closeout reports, a ledger, and sourced estimates in a local SQLite-backed application. [Status table](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/STATUS.md)

AI has a deliberately smaller job. Effort can draft and explain. A builder can make a small web tool inside a locked container. The gateway owns the model credentials, meters calls, and enforces a spending cap. The agent in the container doesn't get the key. Models can be useful at many things. Granting them the right to approve spending or certify success has never been among their better hobbies.

The rules are more important than the plumbing, so the repository tests them as rules. Its bounded exhaustive check sends the real machine through every event ordering for a small cast up to eight events deep. The published report describes roughly 480,000 states and 15 million attempted transitions. It checks that authors, approvers, stewards, and builders can't count toward HELPS. It checks that nobody can manufacture completion, that spending stays under the cap, and that terminal states stay terminal. The project also runs broken variants of the machine to make sure the checker catches missing eligibility, open approval, and missing caps. [Rule check](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/RULE_CHECK.md)

The result covers the modeled cast and event depth. A longer sequence or a larger cast can still contain a surprise, because software remains an endlessly inventive way to learn that the universe has more edge cases than anyone invited to the meeting.

## 3. The failure report is part of the product

The most useful section of this project may be its willingness to leave the dents visible.

The public builder evaluation tested a locked OpenCode builder on synthetic workplace tools. A real Chrome judge exercised the resulting pages. In the first documented batch, Claude Haiku 4.5 shipped 11 of 12 valid builds for about five cents per build. Claude Sonnet 4.5 shipped 8 of 10 valid runs at about sixteen cents. Those are reported measurements from a tiny synthetic evaluation. [Builder evaluation](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/BUILDER_EVAL.md)

The evaluation found practical failures. A swap board could return in the wrong order after reload. An early prompt failed to explain the host allowlist. A judge had its own bad expectation and had to be repaired. AWS access errors prevented some Sonnet runs. A board that changes its order after reload is already the damned emergency. You put the order where you wanted it. The demo has decided to hold an election.

The model-lane evaluation tells a similar story. A 1,024-token response limit cut thorough answers off and sent the feature back to sources-only output. Raising the ceiling to 4,096 restored valid Claude Haiku answers in the small test set. The documented cause was the limit. [Model evaluation](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/MODEL_EVAL.md)

The project also says where the confidence ends. Most model tests use stand-ins. The real-model runs use synthetic data. There's no external security review, SOC 2 report, real screen-reader-user study, production Okta or Entra run, automatic failover, or real Teams tenant result. The connector evidence covers code behavior and fixture tests. Team use in an ordinary grim Tuesday at 4:47 PM remains unmeasured.

## 4. Evidence has different jobs

See / Spec / Send uses several kinds of proof, and blending them would make the story prettier and less true.

Source code and named tests establish that a behavior is implemented and covered in this repository. The demo walkthrough establishes that a scripted server run produced the recorded refusals. Model evaluations establish that particular models produced particular outcomes on small fabricated tasks under stated conditions. CI badges and local test instructions give a reader a route to rerun checks. None of these establishes that an organization got better at work.

That last category is adoption. It needs a pilot with real people, real work, clear consent, a suitable security review, and a way for people to say the thing didn't help. The project has a pilot guide and a status table. It doesn't yet have the outcome that guide is designed to observe. [Pilot guide](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/PILOT_GUIDE.md)

The architecture seems built to survive that future evidence. It allows a proposal to be declined, suspended, forked, or shelved. It preserves reasons. The public README says a leader sets the threshold and an administrator controls accounts, which means the system's social integrity still depends on its operators. That's honest engineering. A rule can stop an event. It can't stop an executive from appointing a committee of cousins to vote on it.

## 5. Send this idea into a real room

The reusable idea is simple enough to carry into almost any AI workflow.

Give the people with the problem a path to describe it. Separate defining the test from approving the spend. Bound the experiment. Keep the machine from certifying its own work. Let other people who live with the result say whether it helped. Save the refusal as carefully as the success.

Plenty of problems need a setting flipped, a process repaired, or a manager who will return an email before building a new civic religion around it. The project even makes room for that possibility at the SEE stage.

The field report ends where the repository itself ends. This is a serious public prototype with documented rules, tests you can inspect, and a real-world pilot still ahead. Its strongest contribution may be the word HELPS. It turns a vague finish line into a question that must be answered by somebody other than the person holding the launch button.

## Why the forum came first

The November decision log explicitly reverses a chat-first plan. The forum would carry the complete process first so the group could prove one set of rules end to end. A connector could then collect a workplace problem without inventing its own authority to decide what happens to it. That's a useful difference if you'd like an idea reported from a chat app to get the same treatment as one reported from the web.

The same ledger keeps a decision in one immutable record and puts later information in a dated update. A disagreement can fork the work under stated conditions, and the fork asks for its own approval and budget. The design gives you a way to disagree without quietly editing what everyone agreed to last Tuesday. The Nov 29 rerun passed all five cases across the recorded refusal walkthrough and the bounded rule tests. The published state and transition counts remain the repository’s reported figures. The status and pilot guide carry the open question about how real teams would use it. [Decision history](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/DECISIONS.md)

## What changed on December 1

Three things landed since the last cutoff. One is a front door, one is a screen, and one is a contract nobody can see yet.

**The door is open.** Anyone who finds the demo can start it without an invite. One click gives a visitor a private, made-up cast of seven and a private copy of four invented stories. They have to take Jose's seat to approve and Cleo's and Priya's seats to vote, so the refusal when they try as the author is the real one. Nothing is faked to make it friendlier. Spending is capped for each visitor, each network, each hour and each day, and the demo rests when a cap is hit instead of showing an error to someone who did nothing wrong. Tries the model builds are served from a separate, isolated origin. [Open demo](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/OPEN_DEMO.md), [live deployment runbook](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/DEPLOY_LIVE_DEMO.md). The tests are `test/open-demo.test.mjs` and `test/open-demo-profile.test.mjs`.

**The privacy screen.** An open door means strangers can type anything into a model somebody else pays for. So format rules now run before a post is stored. Card numbers, SSNs, keys and bank numbers are refused at Post, and the person gets the category and a masked preview, not a lecture. After a post is saved, a local model can check it too. If it flags the post, the item is quarantined: only the author and administrators can read it, and cloud model calls that would include its text are blocked. The tests are `test/privacy-screen.test.mjs` and `test/privacy-persistence.test.mjs`. [Threat model](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/THREAT_MODEL.md), [data map](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/PRIVACY_DATA_MAP.md).

Here's the part that matters most. The live demo runs the format rules only. The small model on the demo box needed over 60 seconds per check, past the 20-second limit, so the model layer is off there. Quarantine is built and tested. It isn't what visitors get today. The documented measurements also come from a set the same person wrote alongside the detectors, so they show the machinery works. They don't estimate real-world recall.

**The claim contract.** This one changes nothing a user sees. `knowledge/claim-contract.js` is test-only. Nothing in the running app imports it. It defines what a piece of decision memory has to carry. Each claim keeps its source and status. A contradiction stays its own record instead of getting averaged away. Agent text can never become a human-approved decision without a person's receipt. Who stands behind a claim, where it is in its life, and what the sources support stay three separate things, never one score. [Fixture](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/test/fixtures/claim-contract/cases.json), [tests](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/test/claim-contract.test.mjs).

Its 18 known-answer cases were written from the rules, then blind-checked by a second AI. That check changed one design choice. A decision isn't a truth claim, it's an authorized choice, so decisions and rejections now carry no true/false status at all. Both checks were AI checks, not human scoring.

### Honest limits

- The demo's address is a temporary tunnel. It changes, so this guide doesn't print it.
- The local model layer is off on the live demo. Only the format rules run there.
- The claim contract changes nothing users see yet.
- The public privacy eval set has 86 items, not 87. It leaves out one fake live-format key, because GitHub push protection blocks it even when it's fake.
- No real employee pilot has happened. That's still the missing main character.

### Receipts

- [README at the reporting cutoff](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/README.md)
- [Workflow status and limits](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/STATUS.md)
- [Recorded refusal walkthrough](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/WATCH_IT_REFUSE.md)
- [Bounded rule-check method](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/RULE_CHECK.md)
- [Open demo design and limits](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/OPEN_DEMO.md)
- [Privacy screen threat model](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/docs/THREAT_MODEL.md)
- [Claim contract and its 18 cases](https://github.com/stevenammer/see-spec-send/blob/f14143464c77cd73d34b361bd69f44d64a30b9b7/knowledge/claim-contract.js)

## What changed on December 7

**Plans get attacked before anything gets built.** The newsletter's next builder, the first public tool that lets strangers spend real model money on their own projects, went through two outside reviews before a line of it was written. One model wrote the plan. Grok and then Gemini Deep Research each tried to break it, the planner checked every claim they made, and I answered only the questions that were mine to answer. The reviews caught real problems: Google's safety filters are off by default on current models, inline click handlers slipped past the code checker, and a lifetime per-network spending cap would have locked out whole mobile carriers. The planner also caught a reviewer recommending a fix that didn't stop the attack it was aimed at. This is the workflow See / Spec / Send is meant to run on its own: the plan is the Spec, each reviewer is a labeled reply on it, and nothing gets sent until the owner says go. [The adversarial planning loop](docs/ADVERSARIAL_PLANNING_LOOP.md)

