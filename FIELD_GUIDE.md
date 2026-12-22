# See / Spec / Send: a field guide

*Updated December 17, 2026. Written with AI help, in my voice, from my newsletters and the files in this repo. Pinned links point at commit [116df76](https://github.com/stevenammer/see-spec-send/tree/116df760afca599e9abc49485e9ba980447bf77e) unless they say otherwise. No real company has piloted this yet, so there's no pilot result in here.*

## The short version

Everybody at work already knows what's broken. The workaround has a name. Somebody has a spreadsheet for it. Nobody fixes it, because the people who feel the problem don't get to build anything.

See / Spec / Send is my attempt at fixing that. Someone posts the problem (See). The group writes down what a fix has to do and how they'll know it worked (Spec). A leader who didn't write the spec approves a small, capped try (Send). AI builds it in a locked box. Then the people who do the work decide whether it helped.

That last part is the whole thing. There's no Done button.

## Watch it say no

In the recorded walkthrough, Nick writes the spec and Jose approves it. Then both of them try to vote that it helped. The server refuses both. A fake "done" event gets refused too. It only flips to HELPS when two other people, the ones who actually used it, say so. A test fails if those refusals ever stop happening. [Watch it refuse](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/WATCH_IT_REFUSE.md)

The rule lives in the code, not in a handbook. Here's the honest catch, though. The approver sets how many votes it takes, and whoever runs the server decides who gets an account. So the rule is only as strong as who you let in.

## What the AI can and can't do

It can draft, explain and build small things inside the locked box. It can't approve anything, spend past the cap or decide whether something helped. A gateway holds the model key and counts every call, so nothing in the box ever sees the key. I don't want a model certifying its own homework.

## How I tested the rules

I sent the real state machine through every order of events for a small cast, up to eight events deep. The report counts roughly 480,000 states and 15 million attempted moves. It checks that authors, approvers and builders can't count toward HELPS, that nobody can fake completion, that spending stays under the cap, and that finished stays finished. I also ran broken versions of the machine to make sure the checker actually catches the mistakes. [Rule check](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/RULE_CHECK.md)

That covers the cast and depth I modeled. A longer run or a bigger cast could still surprise me.

## What broke

- **Builders.** In the first batch, Claude Haiku 4.5 shipped 11 of 12 valid builds at about five cents each. Claude Sonnet 4.5 shipped 8 of 10 at about sixteen cents. Small, made-up test, so don't read too much into it. [Builder evaluation](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/BUILDER_EVAL.md)
- **A board that reshuffled itself.** A swap board came back in the wrong order after a reload. You put things where you wanted them, and the demo decided to hold an election.
- **My own mistakes.** An early prompt didn't explain the host allowlist. The automated judge had a bad expectation of its own and needed fixing. AWS access errors killed some Sonnet runs.
- **Answers cut off mid-sentence.** A 1,024-token limit was chopping thorough answers. Raising it to 4,096 fixed it in the small test set. [Model evaluation](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/MODEL_EVAL.md)

## Why the forum came first

My November decision log reverses a chat-first plan. I built the full process on the web first, so one set of rules works end to end. A chat connector can feed problems in later without inventing its own say over what happens to them. Decisions stay locked once made, and new information goes in a dated update. If people disagree, the work can fork, and the fork needs its own approval and budget. [Decision history](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/DECISIONS.md)

## What changed on December 1

**Anyone can try it.** One click gives a visitor a private, made-up cast of seven and four invented stories. To approve you have to sit in Jose's seat, and to vote you sit in Cleo's and Priya's, so the refusal you get as the author is the real one. Spending is capped per visitor, per network, per hour and per day, and the demo rests instead of throwing an error at someone who did nothing wrong. [Open demo](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/OPEN_DEMO.md)

**A privacy screen.** Strangers can now type into a model somebody else pays for. So card numbers, SSNs, keys and bank numbers get refused at Post, with a masked preview instead of a lecture. A local model can also flag a saved post and quarantine it. Honest part: the live demo only runs the format rules. The small model on the demo box took over 60 seconds per check, past the 20-second limit, so that layer is off there. And I wrote the test set alongside the detectors, so it shows the machinery works, not how well it'd catch things in the real world. [Threat model](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/THREAT_MODEL.md)

**A claim contract.** Users can't see this one yet, and nothing in the app uses it. It defines what a piece of decision memory has to carry: its source, its status, and contradictions kept as their own record instead of averaged away. Agent text can never turn into a human-approved decision without a person's receipt. A second AI blind-checked its 18 test cases and changed one call: a decision isn't true or false, it's an authorized choice. Both checks were AI, not human. [Claim contract](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/knowledge/claim-contract.js)

## What changed on December 7

Plans get attacked before anything gets built. The newsletter's next builder went through two outside reviews before a line of it was written. One model wrote the plan. Grok and then Gemini Deep Research tried to break it, the planner checked every claim, and I answered only the questions that were mine. They caught real problems, like Google's safety filters being off by default and a per-network spending cap that would've locked out whole mobile carriers. The planner also caught a reviewer recommending a fix that didn't stop the attack it was aimed at. That's See / Spec / Send in miniature. [The adversarial planning loop](docs/ADVERSARIAL_PLANNING_LOOP.md)

## Honest limits

- No real employee pilot has happened. That's the main character still missing. [Pilot guide](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/PILOT_GUIDE.md)
- No outside security review, SOC 2 report, real screen-reader study, production Okta or Entra run, or real Teams tenant.
- The demo's address is a temporary tunnel that changes, so I don't print it here.
- The public privacy test set has 86 items, not 87. GitHub's push protection blocks one fake key even when it's fake.

## If you only check one thing

Try the [browser demo](https://stevenammer.github.io/see-spec-send/), click "Watch it play out," and watch it tell the boss no.

## Receipts

- [README](README.md)
- [Status and limits](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/STATUS.md)
- [Refusal walkthrough](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/WATCH_IT_REFUSE.md)
- [Rule check](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/RULE_CHECK.md)
- [Builder evaluation](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/BUILDER_EVAL.md)
- [Open demo](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/OPEN_DEMO.md) and [threat model](https://github.com/stevenammer/see-spec-send/blob/116df760afca599e9abc49485e9ba980447bf77e/docs/THREAT_MODEL.md)

## An offline tour you can run

From a checkout on Node 22.19 or newer, run `npm run quickstart`. It starts the forum on your own machine, makes up a refund problem and four people, and walks them through SEE, SPEC and SEND against the real server. A fixture builds the try, so there's no model and no API key. The server refuses the author's "it helps" and counts it as HELPS once two other people say so. It uses its own throwaway database. Add `-- --no-serve` to play the story and exit. [Quickstart instructions](README.md#try-it-in-two-minutes)
