// The one page shell every server-rendered page uses, so the header, navigation and sign-out look and behave the same
// everywhere. Signed-out pages show only the product name. Admin is listed only for leaders (the route still checks).
export const escapeHtml = value =>
  String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

const NAV = [
  { href: '/search', label: 'Search' },
  { href: '/intelligence', label: 'Investigate' },
  { href: '/mentoring', label: 'Mentoring' },
  { href: '/admin', label: 'Admin', leaderOnly: true },
];

// Two slashes in a rounded square: the separators in "See / Spec / Send". Decorative, so hidden from screen readers.
const MARK = '<svg class="brand-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect width="24" height="24" rx="6"/><path d="M9.5 6.5 6.5 17.5M17.5 6.5l-3 11"/></svg>';

const here = (href, current) => (href === current ? ' aria-current="page"' : '');

export function navigation({ signedOut = false, leader = false, current = '' } = {}) {
  const nav = signedOut ? '' :
    `<nav aria-label="Main"><ul class="nav">${NAV.filter(link => !link.leaderOnly || leader)
      .map(link => `<li><a href="${link.href}"${here(link.href, current)}>${link.label}</a></li>`).join('')}` +
    '<li class="nav-signout"><button type="button" class="linklike" data-signout>Sign out</button></li></ul></nav>';
  return `<header><div class="bar"><a class="brand" href="/"${here('/', current)}>${MARK}<span>See / Spec / Send</span></a>${nav}</div></header>`;
}

// scripts: the page's own scripts. Every signed-in page needs one that handles Sign out (app.js, mentoring.js or intelligence.js).
export function shell(title, content, { signedOut = false, leader = false, current = '', scripts = ['/assets/app.js'], wide = false } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><link rel="stylesheet" href="/assets/app.css"></head>` +
    `<body><a class="skip-link" href="#main-content">Skip to main content</a>${navigation({ signedOut, leader, current })}` +
    `<main id="main-content" tabindex="-1"${wide ? ' class="wide"' : ''}>${content}</main>${scripts.map(src => `<script src="${src}" defer></script>`).join('')}</body></html>`;
}
