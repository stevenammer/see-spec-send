# Design pass, Nov 28, 2026

A leader walked the app in a real browser on a fresh local workspace and listed ten things that made it look unfinished. This pass fixes all ten. The direction is calm and plain: system fonts, the existing blue as the only accent, a 4px spacing scale, visible focus, and dark mode through `prefers-color-scheme`. No new dependencies, no web fonts, no new framework. The only new script is about 40 lines in `public/app.js`.

Screenshots are in [`screens/2026-11-28-design-pass/`](screens/2026-11-28-design-pass/). Each `before-*` file has an `after-*` twin at 1440 px and 390 px wide: `signin`, `home` (one item), `item` (a fresh SEE), `item-specced`, `spec`, `admin` and `words`. `*-spec-it-landing-1440.png` shows where the browser lands after pressing SPEC IT!. Two `after-dark-*` files show dark mode. All content is made up.

## What changed and why

| Finding | Change |
| --- | --- |
| 1. Every page had its own header. Some had no Sign out, Admin and Words had only the product name, and no page linked to Admin. | One shell in `app/layout.js` used by every page module. Signed-out pages show only the product name. Signed-in pages show Search, Investigate, Mentoring, Sign out, and Admin for leaders only (the route still checks). The current page has `aria-current="page"`. Words shows the full header when you're signed in. Search, Knowledge and record pages now load `app.js` so Sign out works there, and `app.js` leaves GET forms (search boxes) alone. |
| 2. The nav links ran together as plain underlined text. | A quiet header bar: a small mark (the two slashes from the name), spaced links, a filled tab with an accent underline for the current page, and Sign out set apart by a divider. At 390 px the product name and Sign out share the first row and the four links fit on the second. |
| 3. Every button was the same solid blue. | Solid blue means the one main action of a section (SPEC IT!, SEND IT!, Approve the try, Post comment, Start a Vision Quest). Everything else is outlined. Shelve, Withdraw, Disable and Demote are outlined in red. Mostly done in CSS by form type, so form markup didn't change. |
| 4. The item page's h1 was the whole problem text, four lines at display size. | The heading is still the full text, but smaller and clamped to two lines. When it's cut off, a "Show the whole problem" button opens it and closes it again (`aria-expanded`). Screen readers always get the full heading. Feed cards clamp the same way. |
| 5. The item and spec pages were one long column of forms. | Item page: title, the "Next" box, then the conversation and the stage's main step, then the record (stage history, spec, decisions), then **More actions**: Revise SEE, Fork, Fork a frozen stage, Check-in, Reassign steward, Close experiment, Shelve and Withdraw as closed cards. While a problem is still being discussed the conversation comes before the spec form, as before. From the decision stage on, the main step comes first. Spec page: the spec as one document panel, SEND IT!, the conversation, the ledger and research, versions, then Update the spec and Fork as cards. Once a leader sends a spec back for revision, the update form stays open because it's the next step. No form's fields, names, routes or CSRF handling changed. |
| 6. After SPEC IT! or SEND IT! the page reloaded at the bottom, far from "Next: ...". | The Next box has `id="next-step"` and `tabindex="-1"`. Before an item or spec page reloads after a change, `app.js` stores a one-time flag in `sessionStorage` and turns off scroll restoration for that reload. On load it scrolls to the box and moves focus there, so screen readers announce it. Pages are still reloaded after the POST, same as before. |
| 7. The consent checkbox sat by itself in the middle of a line. | Checkboxes and radios are their natural size and sit on the same line as their label everywhere (`label:has(> input[type=checkbox])`). |
| 8. Admin headers were misaligned and "Last sign-in" was a raw ISO string. | The table has left-aligned headers, row lines, padding and sideways scrolling on a phone. Times are `<time datetime="...">` with a readable UTC fallback, and `app.js` rewrites them in the reader's own time zone. The audit, retention and hold lists use the same component. |
| 9. Empty states looked like thin bordered boxes. | A soft panel with one sentence and the next action. "No problems posted yet." tells you to post the first one with either button above. An empty thread says to add what you know. `renderThread` now returns nothing when there are no comments, so each page's own empty sentence actually shows (it used to render an empty list instead). |
| 10. The glossary was an indented `dl`. | Each term and its meaning share a row (`<div>` inside the `dl`, which HTML allows), with row lines. On a phone the meaning sits under the term. |

## Tests and checks

- `npm test`, `npm run check:public` and `npm run check:demo` pass.
- `npm run test:a11y` (axe-core 4.14.1, WCAG 2.1 A and AA, 40 page views): no violations before or after. I also ran axe on the screenshot pages in dark mode and it found nothing.
- Browser journeys pass: `manual-path`, `vision-journey`, `stage-freeze`, `break-it`, `try-it`, `decision-outcomes`, `reanalysis-journey`, `hostile-render` and `attack`. `vision-journey` and `manual-path` now open the card that holds the Fork, Shelve or Reassign form before filling it.
- `test:vision-quest` fails on the untouched `main` too (it expects "No build is proposed" on an item that's still in SEE). I left it alone.
- One unit test read the source of `pages-mentoring.js` and `pages-intelligence.js` for the Sign out button. It now renders both pages and checks the button and the script that handles it. The mutants that pointed at moved code point at the new code, and `--check-sources` passes for both mutant lists.

## What I didn't change

- **Copy.** Only what a fix needed: the summary labels on the cards (they reuse each form's own heading), "More actions", "Show the whole problem" and "Show less", and the empty-state sentences for the feed and the spec thread.
- **The Vision Quest, Investigate and Mentoring layouts.** They get the shared header, buttons, fields and empty states, but I didn't regroup their forms. Investigate is still the roughest page.
- **The thread's per-comment Include and Reply forms.** They're smaller now but still always open. Folding them away would need changes in several browser journeys that drive them, and that deserves its own pass.
- **The old screenshots in `docs/screens/`.** They still show the old look. `npm run test:e2e` rewrites them the next time it runs without `SSS_SCREENSHOT_DIR`.
