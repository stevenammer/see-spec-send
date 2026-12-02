// What a person is told when the metered gateway refuses a call. The gateway's own reason strings stay as they are
// (they are matched by tests and by the Effort worker); this maps each to one plain sentence.
const RESETS = 'It starts over at midnight UTC.';
// The open demo's own wording for its per-visitor and per-network limits. These are not errors; the demo is resting.
export const RESTING_SENTENCE = 'The demo is resting. You (or the network you are on) have used up the share it gives each visitor today. Come back tomorrow; it wakes at 00:00 UTC and starts fresh.';
export const BUDGET_SENTENCES = Object.freeze([
  [/^(visitor|network) daily cap exceeded$|^open demo is resting$/, RESTING_SENTENCE],
  [/^day cap exceeded$/, `Today's AI budget is used up. ${RESETS}`],
  [/^global cap exceeded$/, 'The AI budget for this site is used up. An administrator has to raise it before AI works again.'],
  [/daily call limit$|item call limit$/, `You've used all of your AI calls for today. ${RESETS}`],
  [/daily budget exceeded$/, `You've used your share of the AI budget for today. ${RESETS}`],
  [/^(gateway disabled|stopped run)$/, 'AI is switched off right now.'],
]);
// The browser shows a resting demo as a calm state, not an error.
export const budgetCode = message => (budgetSentence(message) === RESTING_SENTENCE ? 'demo_resting' : 'ai_budget');
export const budgetSentence = message => {
  const text = String(message ?? '');
  return BUDGET_SENTENCES.find(([pattern]) => pattern.test(text))?.[1] ?? null;
};
