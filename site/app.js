import { copyable } from './common.js';

const $ = (id) => document.getElementById(id);
const STATUSES = ['active', 'slow', 'dormant', 'abandoned', 'archived'];
const FLAGS = {
  'ignores-issues': 'most outside issues go unanswered',
  'no-release': 'no version tag',
  'popular-but-stale': 'popular but unmaintained',
};
let status = '';

// Repository text is untrusted, so it only ever goes in as textContent.
function el(tag, className, ...children) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
function ago(date) {
  if (!date) return 'never';
  const days = Math.round((Date.now() - Date.parse(date)) / 864e5);
  if (days < 45) return relative.format(-days, 'day');
  if (days < 700) return relative.format(-Math.round(days / 30.4), 'month');
  return relative.format(-Math.round(days / 365), 'year');
}

/** Like ago, but in minutes and hours for the first two days. */
function agoPrecise(date) {
  const minutes = Math.max(0, Math.round((Date.now() - Date.parse(date)) / 6e4));
  if (minutes < 60) return relative.format(-minutes, 'minute');
  if (minutes < 48 * 60) return relative.format(-Math.round(minutes / 60), 'hour');
  return ago(date);
}

const SVG = 'http://www.w3.org/2000/svg';
function svg(tag, attributes, ...children) {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attributes)) node.setAttribute(k, v);
  node.append(...children);
  return node;
}

/** Smooth line through the monthly values. Horizontal tangents keep it from dipping below zero. */
function curve(values, max) {
  const step = 300 / (values.length - 1);
  const y = (v) => 52 - (v / max) * 46;
  return values.reduce((d, v, i) => (i === 0 ? `M0 ${y(v)}`
    : `${d} C${(i - 0.5) * step} ${y(values[i - 1])} ${(i - 0.5) * step} ${y(v)} ${i * step} ${y(v)}`), '');
}

function pulse(months) {
  const max = Math.max(4, ...months);
  const label = `Last 12 months: ${months.reduce((a, b) => a + b, 0)} commits`;
  const line = curve(months, max);
  const title = svg('title', {});
  title.textContent = label;
  return svg('svg', { class: 'pulse', viewBox: '0 0 300 56', preserveAspectRatio: 'none', role: 'img', 'aria-label': label },
    title,
    svg('path', { d: `${line} V56 H0 Z`, fill: 'currentColor', 'fill-opacity': 0.14 }),
    svg('path', { d: line, fill: 'none', 'vector-effect': 'non-scaling-stroke', stroke: 'currentColor', 'stroke-width': 2 }));
}

function icon(p) {
  const box = el('div', 'icon', p.name.match(/[\p{L}\p{N}]/u)?.[0].toUpperCase() ?? '?');
  box.setAttribute('aria-hidden', 'true');
  if (p.icon) {
    const img = el('img');
    img.alt = '';
    img.loading = 'lazy';
    img.referrerPolicy = 'no-referrer';
    // The initial stays in place until the image has really loaded.
    img.addEventListener('load', () => box.classList.add('loaded'));
    img.addEventListener('error', () => img.remove());
    img.src = p.icon;
    box.append(img);
  }
  return box;
}

// The table in the page is the only place where the site states the weights.
const SIGNALS = [...document.querySelectorAll('[data-weight]')].map((cell) => ({
  key: cell.dataset.weight, max: Number(cell.textContent), label: cell.previousElementSibling.textContent,
}));

function breakdown(p) {
  const points = SIGNALS.map(({ key, max }) => (p.parts[key] / 100) * max);
  const sum = Math.round(points.reduce((a, b) => a + b, 0));
  const list = el('dl', '', ...SIGNALS.map(({ label, max }, i) => {
    const meter = el('i');
    meter.style.setProperty('--part', points[i] / max);
    return el('div', '', el('dt', '', label), meter, el('dd', '', `${Number(points[i].toFixed(1))} / ${max}`));
  }));
  const node = el('details', 'why', el('summary', '', 'Why this score'), list);
  if (sum > p.score + 1) node.append(el('p', '', `Adds up to ${sum}, limited to ${p.score} because it is ${p.status}.`));
  return node;
}

function unsafeNote() {
  const link = el('a', '', 'What does this mean?');
  link.href = 'install.html#unsafe';
  return el('p', '', 'This plugin needs useUnsafe and Traefik v3.5 or later. ', link);
}

function install(p) {
  if (!p.module || !p.version) return '';
  const alias = p.repo.split('/')[1].toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const code = `experimental:\n  plugins:\n    ${alias}:\n      moduleName: ${p.module}\n      version: ${p.version}${
    p.unsafe ? '\n      settings:\n        useUnsafe: true' : ''}`;
  const guide = el('a', '', 'How to install a plugin');
  guide.href = 'install.html';
  const options = el('a', '', 'its README');
  options.href = `${p.url}#readme`;
  const node = el('details', 'why', el('summary', '', 'Install'),
    el('p', '', 'Add this to the static configuration and restart Traefik:'), copyable(el('pre', '', el('code', '', code))),
    ...(p.unsafe ? [unsafeNote()] : []),
    el('p', '', 'The options are in ', options, '. ', guide, '.'));
  return node;
}

function row(p) {
  const link = el('a', '', p.name);
  link.href = p.url;
  const { answered, total, people } = p.response;
  const score = el('div', 'score', String(p.score));
  score.title = `${p.score} of 100 points`;
  const vitals = el('dl', 'vitals', ...[
    ['Last commit', ago(p.lastCommit)],
    ['Active quarters', `${p.activeQuarters} of 12`],
    ['Release', ago(p.lastRelease)],
    ['Answered', total ? `${answered} of ${total}, ${people} ${people === 1 ? 'person' : 'people'}` : 'no requests'],
  ].map(([k, v]) => el('div', '', el('dt', '', k), el('dd', '', v))));
  const facts = [p.status, `★ ${p.stars.toLocaleString('en')}`, `${p.forks} fork${p.forks === 1 ? '' : 's'}`, `${p.ownCommits} own commits`, p.version, p.wasm && 'wasm', p.type === 'provider' && 'provider',
    p.license !== 'NOASSERTION' && p.license, p.official && 'official catalog'].filter(Boolean).join(' · ');
  const item = el('li', 'plugin',
    el('div', 'top', icon(p), el('div', 'title', el('h2', '', link), el('div', 'repo', p.repo)), score),
    el('p', 'summary', p.summary));
  const flags = p.flags.map((f) => FLAGS[f] ?? f);
  if (p.basedOn) flags.unshift(`based on ${p.basedOn}`);
  if (flags.length) item.append(el('div', 'flags', ...flags.map((f) => el('span', '', f))));
  item.append(pulse(p.pulse), vitals, el('div', 'facts', facts), install(p), breakdown(p));
  item.style.setProperty('--c', `var(--${p.status})`);
  item.style.setProperty('--score', p.score);
  return item;
}

const SORTS = {
  score: (a, b) => b.score - a.score || b.stars - a.stars,
  stars: (a, b) => b.stars - a.stars,
  commit: (a, b) => (b.lastCommit ?? '').localeCompare(a.lastCommit ?? ''),
};

const colored = (node, s) => (node.style.setProperty('--c', `var(--${s})`), node);
const segments = STATUSES.map((s) => colored(el('i'), s));
const buttons = STATUSES.map((s) => {
  const button = colored(el('button', '', el('b', '', '0'), s), s);
  button.type = 'button';
  button.dataset.status = s;
  return button;
});
$('bar').append(...segments);
$('statuses').append(...buttons);

const UNMAINTAINED = ['abandoned', 'archived'];

// Filters work on the whole catalog, but cards are heavy, so only some are drawn at a time.
const PAGE = 48;
let shown = [];

function showMore() {
  const list = $('list');
  const from = list.children.length;
  list.append(...shown.slice(from, from + PAGE).map(row));
  const drawn = list.children.length;
  $('more').hidden = drawn >= shown.length;
  $('more').textContent = `Load more (${drawn} of ${shown.length} shown)`;
  return list.children[from];
}

function render(plugins) {
  const words = $('q').value.toLowerCase().split(/\s+/).filter(Boolean);
  const matching = plugins.filter((p) => {
    const text = `${p.name} ${p.repo} ${p.summary}`.toLowerCase();
    return words.every((w) => text.includes(w)) && (!$('type').value || p.type === $('type').value)
      && (!$('official').checked || p.official);
  });
  const counts = STATUSES.map((s) => matching.filter((p) => p.status === s).length);
  STATUSES.forEach((s, i) => {
    segments[i].style.setProperty('--n', counts[i]);
    segments[i].hidden = counts[i] === 0;
    segments[i].className = status && status !== s ? 'off' : '';
    buttons[i].setAttribute('aria-pressed', String(status === s));
    buttons[i].firstChild.textContent = counts[i];
  });
  // Choosing a status shows it even if it is hidden by default.
  const visible = matching.filter((p) => (status ? p.status === status
    : $('abandoned').checked || !UNMAINTAINED.includes(p.status)));
  const hidden = status ? 0 : matching.length - visible.length;
  shown = visible.sort(SORTS[$('sort').value]);
  $('count').textContent = `${shown.length} plugin${shown.length === 1 ? '' : 's'}${hidden ? `, plus ${hidden} abandoned or archived not shown` : ''}`;
  $('list').replaceChildren();
  showMore();
}

try {
  const res = await fetch('catalog.json');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const { plugins, generatedAt } = await res.json();
  $('type').append(...[...new Set(plugins.map((p) => p.type))].sort().map((t) => new Option(t, t)));
  const updated = $('updated').querySelector('time');
  updated.dateTime = generatedAt;
  updated.title = new Date(generatedAt).toLocaleString('en', { dateStyle: 'long', timeStyle: 'short' });
  updated.textContent = agoPrecise(generatedAt);
  $('updated').hidden = false;
  $('filters').addEventListener('input', () => render(plugins));
  $('filters').addEventListener('submit', (e) => e.preventDefault());
  // Move the focus to the first new card, so keyboard users continue from there.
  $('more').addEventListener('click', () => showMore()?.querySelector('h2 a').focus({ preventScroll: true }));
  $('statuses').addEventListener('click', (e) => {
    const chosen = e.target.closest('button')?.dataset.status;
    if (!chosen) return;
    status = status === chosen ? '' : chosen;
    render(plugins);
  });
  render(plugins);
} catch (error) {
  $('count').textContent = `The catalog could not be loaded (${error.message}). Try reloading the page.`;
}
