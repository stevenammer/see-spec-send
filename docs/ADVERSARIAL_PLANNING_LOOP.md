# The Adversarial Planning Loop

How I plan anything that matters before an AI builds it. One strong model plans, several outside models try to break the plan, the planner checks their work, and only then does a cheaper model build it.

I'm using this for my newsletter builds now. It's also the workflow I want E.F.F.O.R.T. and See / Spec / Send to run on their own.

## Why

- **One model reviewing its own plan agrees with itself.** Different models were trained differently and know different corners of the world: Google's model knows Google Cloud, another knows the security forums. Each one catches things the others miss.
- **Reviewers make mistakes too.** In the first real run, one reviewer recommended a fix that doesn't actually stop the attack it was aimed at. Another gave correct advice from a source I had to verify. So the planner checks every claim before anything changes.
- **Building is the expensive part to redo.** A finding caught in the plan costs a paragraph. Caught after launch, it costs a rebuild, money, or someone's privacy.

## The roles

| Role | Who | Job |
|---|---|---|
| Owner | Me | States the goal in plain words. Makes the calls that are mine to make. Says "go." |
| Planner | The strongest model I have (today Claude Opus) | Researches, writes the plan, triages every review, asks me questions, folds answers in. Never builds. |
| Reviewers | Other chat models, one per round (the first run used Grok, Gemini Deep Research, ChatGPT, Perplexity, Mistral, Qwen, Muse, DeepSeek and Venice) | Attack the plan from their home turf. Never edit it. |
| Agentic helper | A model that can act, kept on a short leash (the first run used Muse) | Does prep work the plan needs: test specs, attack fixtures, how-to guides. Files only, fake domains only, nothing sent to live sites. |
| Orchestrator | A mid-tier model (today Claude Sonnet) | Runs the frozen plan, slices the work, judges results. |
| Helpers | The cheapest models that can do it (Claude Haiku, free APIs, local models) plus plain scripts | Searching, reading, running tests, bulk text. |

## The loop

### 1. Brief
I say what I want in plain words, even if it's messy. The planner reads everything that already exists before asking me anything: past notes, the code, earlier attempts.

### 2. Research, sanity, grounding
The planner does three passes:
- **Research.** What already exists out there: products, open source, forums, papers, and how competitors' websites and manuals changed over time (the Wayback Machine shows what they learned the hard way).
- **Sanity.** What our own past work actually proved versus what it claimed. Every number traces back to an evidence file.
- **Grounding.** Every platform fact (prices, limits, model settings) gets a source, a date and a confidence level: H (read the primary doc), M (secondary source) or L (unverified). Facts change monthly, so stale facts are the main enemy.

### 3. Questions to the owner
The planner asks only what's genuinely mine to decide: money, privacy, people, taste. At most four questions at a time, multiple choice, each with a recommended option and a one-line why. Everything else it decides and writes down as an assumption I can overrule.

### 4. One plan file
A single Markdown file:
- a one-screen summary for me
- a decisions table
- the grounding table
- the spec
- how the build will run cheaply
- risks
- a **review history** section listing everything already raised and settled

It's sanitized so it can be pasted anywhere (no keys, emails, IPs or account IDs). It's versioned: v1, v2, and so on, with old versions kept.

### 5. Review rounds
Each round goes to a different outside model, and every round is a **full review**, the same as the first one. A model isn't limited to the gaps the earlier reviewers left. Its prompt has three parts:
- **Part A, the full pass:** attack the whole plan (security, money, abuse, facts, beginners, legal, accessibility, operations, schedule), extend the research, and check the prompting rules.
- **Part B, for you specifically:** an addendum aimed at that model's home turf. Google's model gets the Google Cloud questions; a search engine model gets the fact-checking.
- **Part C, open questions:** everything still UNVERIFIED or undecided, for anyone who can answer it.

The **review history** section tells each reviewer what's already known. Where it agrees, a word is enough. Where it would extend or disagree, it brings new evidence. Fresh eyes on the whole plan keep catching things, even late: the third round found a contradiction the planner had written into its own cost rules.
- **Required format:** severity, section, a concrete failure scenario, a source with a date, the smallest fix, anything unconfirmed marked UNVERIFIED, and a ranked top 5.
- **Deep research mode** when the round is mostly about checking current facts. A normal chat when it's mostly about reasoning over the plan.

### 6. Triage (the planner checks the reviewers)
For every round the planner:
- **Verifies claims.** Do the cited URLs exist? Do the page titles match? For anything that would change the plan, it runs its own quick search.
- **Sorts findings** into Adopted, Rejected (with the reason) and Corrected (the reviewer was wrong, and here's what's actually true).
- **Lists new assumptions** the changes create.
- **Asks the owner** only the questions the round raised that are mine to answer.
- **Offers a follow-up prompt** for the same reviewer if it skipped sources or missed something close to its specialty.

### 7. Fold
The planner writes the next version of the plan, updates the review log, rewrites the "don't repeat" list, saves copies where I can reach them (Drive and my phone), and writes the next round's prompt.

### 8. Stop rule and the final-truth page
Freeze the plan when a full round turns up no new critical or high finding, or when the owner says it's good enough. Whatever is still open gets listed as a known, accepted risk.

After nine rounds a plan has history in it, and the builder shouldn't have to sort that out. So freezing means writing one **FINAL TRUTH** section at the top with a precedence rule: later rounds win, and the history section explains but never instructs.

### 8.5 One last pass, from the people it's for
After the engineering rounds, every model does one more full pass on the frozen plan, **as the readers**: the skeptic, the intimidated beginner on a phone, the person who sees no point, the security worrier, the gift recipient, a screen-reader user abroad, a curious teenager. Each one reports where that reader would quit, feel tricked or talked down to, or get hurt, plus the one small change that helps most. Engineers catch what breaks. This pass catches what nobody would use.

### 9. Handoff, with the planner as source of truth
The planner writes a short kickoff file for the orchestrator. It says what to read and in what order, which accounts and permissions apply, how to work cheaply, what "done" means, and that production deploys still need the owner's go.

The planner stays available but stays out of the way. It keeps its own context clean so it can answer questions about the plan, and the late reviews flow to the builder as **plan changes in a shared state file**, not as interruptions.

### 9.5 Build cheaply, judged by tests the builder never sees
- Before the build starts, a separate agent writes acceptance tests from the frozen spec and locks them away. The builder never sees them.
- The orchestrator slices the work. Helpers and scripts do the grinding. Loops are scripts that print one line, so no model is paid to watch tests run.
- The planner comes back only at gates: a review at the end of each day and one before launch.
- Nothing ships without the owner's "go."

### 10. Parallel work
Anything the open review questions can't affect starts right away instead of waiting. On the first run, fixing last week's issue ran alongside review round 2.

## What the rounds caught (first real run, Dec 7, 2026)

| Round | Reviewer | Real catches | What the planner corrected or rejected |
|---|---|---|---|
| 1 | Grok | Background-job retries could charge twice. Two simultaneous builds could both slip under a cap. Show the reader's remaining budget in cents. | Rejected: device fingerprinting (contradicts the privacy message). Corrected: its fix for gifts "phoning home" doesn't actually stop a sandboxed page from navigating itself. |
| 2 | Gemini Deep Research | Google's safety filters are **off by default** on current models (our plan assumed on). Inline `onclick` code skipped the code checker. A schema forced the AI to skip the interview. A per-network lifetime cap would lock out whole mobile carriers. A free fallback tier would let Google train on readers' text. | Corrected round 1: grouping addresses by /48 for dollar caps would punish whole carriers, so it's now an hourly rate limit only. Partly adopted: a Google-side budget alert instead of an automatic billing shutoff. Owner call: keep the free fallback, but tell readers plainly that AI providers can train on what they type, and teach them to keep private things private. |
| 3 | ChatGPT | Google's terms bar AI apps likely to be used by under-18s, so the builder became adults-only. The free tier can't serve Europe, so the fallback changed. A "build it yourself" export, because the real goal is that readers can make the next one without my site. Tests that click a button without checking the result prove nothing. A contradiction in the planner's own loop design. | Adopted almost everything. Owner calls: adults only, a different fallback for Europe, delay the issue if the safety gate isn't green, and skip paid copyright registration for now. |
| 4 | Perplexity | A real blank-page bug: a sandboxed page embedded the old way inherits the outer page's security rules, so every shared gift would have rendered empty. Google's own terms say the free Gemini API is "not for consumer use". | Corrected later: one of its fact "corrections" was about a different feature, and round 6 restored the original. |
| 5 | Mistral (Le Chat) | A leftover line that would still have blanked shared gifts. Caching could never kick in at our size. A check-in so a gift that tries to phone home gets stopped within seconds. | Not taken: a paid fallback model. |
| 6 | Qwen | Four more escape routes in the code checker (a video-call API, three ways to reach the browser's globals, an old SVG animation trick). Moderation before download, not just share. Retries that could charge twice. | Its fix for phone tab-switching replaced the check-in design. |
| 7 | Muse (agentic) | The last escape route (`document.defaultView` is the window). Two money rules that contradicted each other. Steven's own live Issue 4 code already did half the job. | Corrected: an endpoint "conflict" that wasn't one, and a link it called broken that worked. Then it built 40 test specs, 73 attack and harmless sample pages, and a save-and-open guide. |
| 8 | DeepSeek | The database driver couldn't actually hold the spending locks. A crashed background job could call the AI twice and only record once. The builder's own security header would have blanked previews once deployed. | Wrong: said the See / Spec / Send repo wasn't public. |
| 9 | Venice | The best money ledger was already live in Interview Coach, not where the plan assumed. A license mix-up the planner had made (Apache-2.0, not MIT). | Didn't open the plan files and reviewed the repos instead, which turned out useful. |

**What nine rounds added up to:** about 150 findings, roughly 30 of them critical or high. The planner caught 8 reviewer mistakes and made 3 of its own that reviewers caught. The owner answered about 25 decisions, mostly money, privacy and reach. The plan went from v1 to v13 in one day.

## How E.F.F.O.R.T. and See / Spec / Send should run this (proposed)

**See / Spec / Send** already has the shape:
- **See** is the brief.
- **Spec** is the plan plus its review rounds. Each outside reviewer is a labeled AI reply on the Spec thread, and the planner's triage is the pinned summary.
- **Approve** is the owner's "go" after the stop rule.
- **Send** is the cheap build, judged by the hidden tests.
- **"It helps"** is the owner confirming the result in real use.

**E.F.F.O.R.T.** should automate the planner's busywork:
- Send each round to the reviewers that have an API: Gemini directly; others as free lanes allow. Models I only reach through a chat app stay copy-and-paste: E.F.F.O.R.T. hands me the plan and prompt as one paste-ready card.
- Run the claim checker automatically (do the URLs exist, do the titles match) before the planner reads anything.
- Turn the planner's owner questions into tap-to-answer cards.
- Bump the plan version, update the review log and the "don't repeat" list, and file everything where I can see it.

The judgment steps stay with the planner and me: triage, corrections, decisions. The point is that the loop runs while I'm at work, and I only get asked the questions that are actually mine.

## Rules that keep it honest

- Every reviewer finding needs a source, or it's treated as an opinion.
- The planner checks reviewers. Reviewers don't check each other.
- Settled decisions are listed so nobody burns a round re-arguing them. A reviewer can still flag a settled decision as dangerous, in one line.
- Shareable plans never contain secrets, private names or account details.
- A test changed after a build is a new test with a logged reason, never a quiet edit.
