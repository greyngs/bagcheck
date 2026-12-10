import path from 'node:path';
import type { Duplicate, Profile, ReviewItem, ReviewKind, ReviewReport } from '../review/types.ts';
import { originLabel } from './fit-text.ts';
import { bar, contentSecurityPolicy, esc, INK, MAX_ROWS, more as moreOf } from './html.ts';
import { STYLE } from './html-style.ts';
import { num, plural } from './text.ts';

const MAX_PROJECTS_SHOWN = 12;

/** What the review page adds to the leaflet's style: the placement grid. Part of the one hashed style block. */
const REVIEW_STYLE = `
.grid td.cell,.grid th.cell{text-align:center;width:1%;padding:7px 8px;white-space:nowrap}
.grid th.cell{text-transform:none;letter-spacing:0;font-size:12px;max-width:9em;overflow:hidden;text-overflow:ellipsis}
.grid td.cell svg{width:10px;height:10px;vertical-align:middle}
.grid tr.group td{padding-top:18px;border-bottom:1.5px solid var(--ink);font-weight:700}
`;
const PAGE_STYLE = STYLE + REVIEW_STYLE;

const KINDS: ReadonlyArray<readonly [ReviewKind, string]> = [
  ['skill', 'Skills'], ['command', 'Commands'], ['agent', 'Subagents'], ['rule', 'Rules'], ['plugin', 'Plugins'], ['mcp', 'MCP servers'],
];

interface Page {
  readonly report: ReviewReport;
  readonly home: string;
}

/** A folder with the home folder shortened to `~`, escaped. */
function where(page: Page, dir: string): string {
  const inHome = dir === page.home || dir.startsWith(page.home + path.sep);
  return esc(inHome ? `~${dir.slice(page.home.length)}` : dir);
}

const projectName = (dir: string): string => esc(dir.split(/[\\/]/).filter((s) => s !== '').pop() ?? dir);
// Tokens show as estimates (~), uses as exact counts: they are not the same kind of number.
const tokens = (n: number | null): string => (n === null ? '<span class="muted">not measured</span>' : n === 0 ? '0' : `~${num(n)}`);
const uses = (n: number | null): string => (n === null ? '<span class="muted">not measured</span>' : num(n));
const more = (total: number, shown: number, what: string): string => moreOf(total, shown, what, 'bagcheck review --json');
const dot = `<svg viewBox="0 0 10 10" aria-hidden="true"><circle cx="5" cy="5" r="4" fill="${INK}"/></svg>`;

const userItems = (r: ReviewReport): readonly ReviewItem[] => r.items.filter((i) => i.place.where !== 'project');
const loaded = (items: readonly ReviewItem[]): number => items.reduce((s, i) => s + (i.tokensPerTurn ?? 0), 0);

function head(page: Page): string {
  const { report } = page;
  const w = report.window;
  const span = w.from === null || w.to === null ? '' : `, ${esc(w.from.slice(0, 10))} to ${esc(w.to.slice(0, 10))}`;
  return `<div class="top"><span>Package leaflet: your own setup</span><span>bagcheck, read only</span></div>
<h1>Your Claude Code setup</h1>
<p class="sub">${plural(report.projects.length, 'project')} · uses from ${plural(w.sessions, 'transcript')}${span} · <code>~/.claude</code></p>
<div class="intro"><div class="readme"><h2>Read all of this leaflet before you move anything.</h2><ul>
<li>Nothing was moved, removed or run to write it: bagcheck only read files.</li>
<li>Token figures are estimates, at about 3 characters per token. Uses are hints: a piece can help without being called by name.</li>
<li>Rules and hooks leave no trace by name, so their uses are not measured.</li></ul></div>
<nav class="contents" aria-label="Contents"><h2>What is in this leaflet</h2><ol>
<li><a href="#load">What every session carries</a></li><li><a href="#place">Where each piece belongs</a></li>
<li><a href="#unused">Not called</a></li><li><a href="#twice">The same thing twice</a></li><li><a href="#other">Other information</a></li></ol></nav></div>`;
}

function verdict(report: ReviewReport): string {
  const user = userItems(report);
  if (user.length === 0) return '<p class="verdict">Your user setup is empty: <code>~/.claude</code> adds nothing to your sessions.</p>';
  const some = user.filter((i) => i.place.where === 'profile');
  const none = user.filter((i) => i.place.where === 'none');
  const certain = report.duplicates.filter((d) => d.certainty === 'certain').length;
  const unused = user.filter((i) => i.uses === 0).length;
  const parts = [
    some.length > 0 ? ` <b>${plural(some.length, 'piece')}</b> ${some.length === 1 ? 'is' : 'are'} only for some of your projects and ${some.length === 1 ? 'adds' : 'add'} about ${num(loaded(some))} tokens to the others.` : '',
    none.length > 0 ? ` <b>${plural(none.length, 'piece')}</b> ${none.length === 1 ? 'is' : 'are'} for none of them and ${none.length === 1 ? 'adds' : 'add'} about ${num(loaded(none))} tokens to all.` : '',
    some.length + none.length === 0 ? ' Every piece in it is for all your projects.' : '',
    certain > 0 ? ` ${plural(certain, 'piece')} ${certain === 1 ? 'is' : 'are'} there twice.` : '',
    unused > 0 ? ` ${plural(unused, 'piece')} ${unused === 1 ? 'was' : 'were'} never called in these transcripts.` : '',
  ];
  return `<p class="verdict">Your user setup adds <b>about ${num(loaded(user))} tokens to every turn</b>, in every project.${parts.join('')}</p>`;
}

function loadSection(report: ReviewReport): string {
  const user = userItems(report);
  const rows = KINDS.map(([kind, label]) => {
    const of = user.filter((i) => i.kind === kind);
    return { label, count: of.length, tokens: of.some((i) => i.tokensPerTurn !== null) ? loaded(of) : null };
  }).filter((r) => r.count > 0);
  const max = Math.max(0, ...rows.map((r) => r.tokens ?? 0));
  const body = rows.map((r) => `<tr><td><b>${r.label}</b></td><td class="num">${num(r.count)}</td><td class="num">${tokens(r.tokens)}</td><td class="bar">${r.tokens === null ? '' : bar(r.tokens, max)}</td></tr>`).join('');
  return `<section id="load"><h2><span class="n">1.</span>What every session carries</h2>
<div class="two wide"><div>${verdict(report)}</div><div><table><thead><tr><th>In ~/.claude</th><th class="num">Count</th><th class="num">Tokens per turn</th><th class="bar"><span class="muted">share</span></th></tr></thead><tbody>${body || '<tr><td colspan="4">Nothing Claude Code loads.</td></tr>'}</tbody></table>
<p class="note">Scoped rules load only when Claude touches a matching file, so they count as 0. MCP servers load tool schemas that are not measured here.</p></div></div></section>`;
}

function profileNote(p: Profile, projects: number): string {
  const others = projects - p.projects.length;
  if (p.tokensPerTurn === 0 || others <= 0) return 'Moving them saves no tokens; it only tidies.';
  return `Moving them saves about ${num(p.tokensPerTurn)} tokens per turn in ${others === 1 ? 'the other project' : `the other ${num(others)} projects`}.`;
}

const sameProjects = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, k) => x === b[k]);

/**
 * One row per piece that is not for every project, one column per project: a dot where it belongs. Projects some
 * piece belongs to come first; past the cap, a last column counts the projects not shown.
 */
function placeGrid(page: Page): string {
  const { report } = page;
  const user = userItems(report);
  const fitsOf = (i: ReviewItem): readonly string[] => (i.place.where === 'profile' ? i.place.projects : []);
  const named = new Set(user.flatMap(fitsOf));
  const ordered = [...report.projects.filter((p) => named.has(p.path)), ...report.projects.filter((p) => !named.has(p.path))];
  const projects = ordered.slice(0, MAX_PROJECTS_SHOWN);
  const shown = new Set(projects.map((p) => p.path));
  const hidden = ordered.length > projects.length;
  const cols = projects.map((p) => `<th class="cell" title="${where(page, p.path)}">${projectName(p.path)}</th>`).join('') + (hidden ? '<th class="cell">Others</th>' : '');
  const row = (i: ReviewItem): string => {
    const fits = fitsOf(i);
    const cells = projects.map((p) => `<td class="cell">${fits.includes(p.path) ? `${dot}<span class="muted"> yes</span>` : ''}</td>`).join('');
    const elsewhere = fits.filter((f) => !shown.has(f)).length;
    return `<tr><td>${esc(i.kind)} <b>${esc(i.name)}</b></td><td class="num">${tokens(i.tokensPerTurn)}</td><td class="num">${uses(i.uses)}</td>${cells}${hidden ? `<td class="cell">${elsewhere > 0 ? `+${num(elsewhere)}` : ''}</td>` : ''}</tr>`;
  };
  const span = 3 + projects.length + (hidden ? 1 : 0);
  const group = (title: string, note: string, items: readonly ReviewItem[]): string => {
    if (items.length === 0) return '';
    const cut = items.length > MAX_ROWS ? `<tr><td colspan="${span}" class="note">…and ${plural(items.length - MAX_ROWS, 'piece')} more. The full list is in <code>bagcheck review --json</code>.</td></tr>` : '';
    return `<tr class="group"><td colspan="${span}">${title} <span class="note">${note}</span></td></tr>${items.slice(0, MAX_ROWS).map(row).join('')}${cut}`;
  };
  const byProfile = report.profiles.map((p) => group(
    `Profile ${esc(p.stacks.join(' + ') || 'without a shared stack')}, ${plural(p.projects.length, 'project')}`,
    profileNote(p, report.projects.length),
    user.filter((i) => i.place.where === 'profile' && sameProjects(i.place.projects, p.projects)),
  ));
  const none = group('None of your projects', 'About stacks no project uses, and no session called them.', user.filter((i) => i.place.where === 'none'));
  const rows = [...byProfile, none].join('');
  if (rows === '') return '<p>Every piece in <code>~/.claude</code> is for all your projects: nothing to move.</p>';
  const extra = hidden ? `<p class="note">Showing ${num(projects.length)} of ${plural(report.projects.length, 'project')}; Others counts the rest.</p>` : '';
  return `<table class="grid"><thead><tr><th>Piece</th><th class="num">Tokens per turn</th><th class="num">Uses</th>${cols}</tr></thead><tbody>${rows}</tbody></table>${extra}`;
}

function placeSection(page: Page): string {
  const base = userItems(page.report).filter((i) => i.place.where === 'base');
  const baseRows = base.slice(0, MAX_ROWS).map((i) => `<tr><td>${esc(i.kind)} <b>${esc(i.name)}</b></td><td class="num">${tokens(i.tokensPerTurn)}</td><td class="num">${uses(i.uses)}</td></tr>`).join('');
  return `<section id="place"><h2><span class="n">2.</span>Where each piece belongs</h2>
<p>A piece about a stack only some of your projects use belongs in those projects' <code>.claude</code> folders. Everywhere else it costs tokens and adds a choice Claude does not need. Projects whose sessions called a piece count as using it.</p>
<h3>Only in some projects, or in none</h3>${placeGrid(page)}
<h3>The base: right where it is, in ~/.claude</h3>${base.length === 0 ? '<p>None.</p>' : `<table><thead><tr><th>Piece</th><th class="num">Tokens per turn</th><th class="num">Uses</th></tr></thead><tbody>${baseRows}</tbody></table>${more(base.length, MAX_ROWS, 'piece')}`}
<p class="note">bagcheck does not move files. <code>/bagcheck:review</code> has Claude check these places and write the commands for you to run.</p></section>`;
}

function unusedSection(page: Page): string {
  const unused = userItems(page.report).filter((i) => i.uses === 0);
  const body = unused.length === 0
    ? '<p>Every piece that can be counted was called at least once.</p>'
    : `<table><thead><tr><th>Piece</th><th>Where it lives</th><th class="num">Tokens per turn</th></tr></thead><tbody>${unused.slice(0, MAX_ROWS).map((i) => `<tr><td>${esc(i.kind)} <b>${esc(i.name)}</b></td><td>${esc(originLabel(i.origin))}<br><span class="path">${where(page, i.path)}</span></td><td class="num">${tokens(i.tokensPerTurn)}</td></tr>`).join('')}</tbody></table>${more(unused.length, MAX_ROWS, 'piece')}`;
  return `<section id="unused"><h2><span class="n">3.</span>Not called in these ${plural(page.report.window.sessions, 'transcript')}</h2>
${body}<p class="note">Claude Code keeps only recent transcripts. A piece you use once a quarter can show 0 here; judge before you remove anything.</p></section>`;
}

const WHY: Record<Duplicate['reason'], string> = {
  'same-name': 'Same name', 'similar-name': 'Similar name', 'similar-description': 'Similar description', 'same-hook': 'Same event and tools', 'same-mcp-name': 'Same server name',
};

function twiceSection(report: ReviewReport): string {
  const ref = (p: Duplicate['a']): string => `${esc(p.kind)} <b>${esc(p.name)}</b> <span class="muted">${esc(originLabel(p.origin))}</span>`;
  const rows = report.duplicates.slice(0, MAX_ROWS).map((d) =>
    `<tr><td>${ref(d.a)}</td><td>${ref(d.b)}</td><td>${WHY[d.reason]}${d.score === null ? '' : `, ${Math.round(d.score * 100)}% alike`}<br>${d.certainty === 'certain' ? '<span class="flag red">both load</span>' : '<span class="review">check</span>'}</td></tr>`);
  const body = rows.length === 0
    ? '<p>Nothing in your setup looks like the same piece twice.</p>'
    : `<table><thead><tr><th>One</th><th>The other</th><th>Why</th></tr></thead><tbody>${rows.join('')}</tbody></table>${more(report.duplicates.length, MAX_ROWS, 'pair')}`;
  return `<section id="twice"><h2><span class="n">4.</span>The same thing twice</h2>
<p>A plugin's pieces carry its name (<code>plugin:skill</code>), so a piece with the same name as yours does not replace it: both load, and both are paid for.</p>${body}</section>`;
}

function otherSection(page: Page): string {
  const { report } = page;
  const projects = report.projects.length === 0
    ? '<p>No projects were found in Claude Code\'s history.</p>'
    : `<table><thead><tr><th>Project</th><th>Stacks</th></tr></thead><tbody>${report.projects.slice(0, MAX_ROWS).map((p) => `<tr><td class="path">${where(page, p.path)}</td><td>${p.stacks.map(esc).join(', ') || '<span class="muted">no stack marker</span>'}</td></tr>`).join('')}</tbody></table>`;
  const warnings = report.warnings.length === 0 ? '<p>None.</p>' : `<ul>${report.warnings.slice(0, MAX_ROWS).map((w) => `<li class="note">${esc(w)}</li>`).join('')}</ul>${more(report.warnings.length, MAX_ROWS, 'warning')}`;
  return `<section id="other"><h2><span class="n">5.</span>Other information</h2>
<div class="two"><div><h3>Projects read</h3>${projects}</div><div><h3>Warnings while reading</h3>${warnings}
<h3>How these figures were made</h3><p class="note">Tokens per turn: characters of each listing entry, or of an unscoped rule's body, divided by 3. Uses: calls by name in the transcripts Claude Code keeps, counted by project; only names and counts were read, never what was said. Places: the stacks a piece names, matched against the marker files in each project. Nothing in this leaflet was sent anywhere.</p></div></div></section>`;
}

/** The review as one self-contained HTML page: no script, no network, every read value escaped. */
export function renderReviewHtml(report: ReviewReport, generatedAt: Date, home: string): string {
  const page: Page = { report, home };
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(PAGE_STYLE)}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Your setup: bagcheck leaflet</title>
<style>${PAGE_STYLE}</style></head>
<body><main class="sheet">
${head(page)}${loadSection(report)}${placeSection(page)}${unusedSection(page)}${twiceSection(report)}${otherSection(page)}
<footer class="foot"><span>This leaflet was written by bagcheck on ${generatedAt.toISOString().slice(0, 10)}, reading files only.</span><span>This page lists your local folders and projects: check it before you share it.</span></footer>
</main></body></html>
`;
}
