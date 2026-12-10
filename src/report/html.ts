import { createHash } from 'node:crypto';
import type { BudgetFinding, ClashEvidence, FitReport, NotApplying, Overlap } from '../fit/types.ts';
import { costOf, type PluginCost } from '../inspect/cost.ts';
import type { HookSummary, PluginInspection, ServerSummary } from '../inspect/types.ts';
import { originLabel } from './fit-text.ts';
import { STYLE } from './html-style.ts';
import { clean, num, plural } from './text.ts';
import { summaryOfInspection, turnMap, type MapEntry, type Stop } from './turn-map.ts';

const MAX_DOTS = 600;
const DOT_COLUMNS = 50;
export const MAX_ROWS = 60;
const MAX_QUOTE_CHARS = 160;
const MAX_NAMES = 8;
export const INK = '#121418';
const RED = '#c0001a';

/** Every value read from a file goes through here: invisible characters are dropped, then HTML is escaped. */
export function esc(text: string): string {
  return clean(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The page allows no script, no network and only the one style block it carries, pinned by its hash. */
export function contentSecurityPolicy(style: string): string {
  const hash = createHash('sha256').update(style).digest('base64');
  return `default-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'`;
}

const pieceName = (name: string, plugin?: string): string =>
  `<b>${esc(name)}</b>${plugin === undefined ? '' : ` <span class="muted">${esc(plugin)}</span>`}`;

/** A note under a capped list, naming the command that prints all of it. */
export const more = (total: number, shown: number, what: string, command = 'bagcheck fit --json'): string =>
  total > shown ? `<p class="note">…and ${plural(total - shown, what)} more. The full list is in <code>${command}</code>.</p>` : '';

/** The parts of a plugin's cost that add up across the plugins of a marketplace. */
type Totals = Omit<PluginCost, 'listing'>;

function sumCosts(costs: readonly PluginCost[]): Totals {
  const add = (pick: (c: PluginCost) => number): number => costs.reduce((s, c) => s + pick(c), 0);
  const kind = (k: 'skills' | 'commands' | 'agents') => ({ count: add((c) => c[k].count), tokensPerTurn: add((c) => c[k].tokensPerTurn) });
  return {
    tokensPerTurn: add((c) => c.tokensPerTurn),
    skills: kind('skills'),
    commands: kind('commands'),
    agents: kind('agents'),
    hooks: { count: add((c) => c.hooks.count), onEveryToolCall: add((c) => c.hooks.onEveryToolCall), useModel: add((c) => c.hooks.useModel) },
    mcp: add((c) => c.mcp),
    lsp: add((c) => c.lsp),
    rulesIfCopied: { count: add((c) => c.rulesIfCopied.count), scoped: add((c) => c.rulesIfCopied.scoped), tokensPerTurn: add((c) => c.rulesIfCopied.tokensPerTurn) },
  };
}

/** A horizontal bar for a share of the largest value; decorative, the number sits beside it. */
export const bar = (value: number, max: number): string => {
  const width = max === 0 ? 0 : Math.max(value > 0 ? 1 : 0, Math.round((value / max) * 1000) / 10);
  return `<svg viewBox="0 0 100 10" preserveAspectRatio="none" aria-hidden="true"><rect width="100" height="10" fill="#eef0f2"/><rect width="${width}" height="10" fill="${INK}"/></svg>`;
};

function title(report: FitReport): string {
  const c = report.candidate;
  if (c.kind === 'marketplace') return esc(c.marketplace ?? 'Marketplace');
  return esc(c.plugins[0]?.name ?? c.path.split(/[\\/]/).pop() ?? 'Folder');
}

function head(report: FitReport): string {
  const c = report.candidate;
  const first = c.plugins[0];
  const facts =
    c.kind === 'marketplace'
      ? [`Marketplace, ${plural(c.plugins.length, 'plugin')} in this folder, counted as if all were installed${c.remotePlugins.length > 0 ? `; ${num(c.remotePlugins.length)} more hosted elsewhere were not read` : ''}`]
      : [first?.version ? `version ${esc(first.version)}` : '', first?.author ? `by ${esc(first.author)}` : ''].filter((f) => f !== '');
  const installed = report.alreadyInstalled.length > 0 ? ` Already installed: ${report.alreadyInstalled.map(esc).join(', ')}; compared without it.` : '';
  return `<div class="top"><span>Package leaflet: information for the user</span><span>bagcheck, read only</span></div>
<h1>${title(report)}</h1>
<p class="sub">${[...facts, `<code>${esc(c.path)}</code>`].join(' · ')}</p>
${first?.description && c.kind !== 'marketplace' ? `<p class="sub">${esc(first.description)}</p>` : ''}
<div class="intro"><div class="readme"><h2>Read all of this leaflet before you install it.</h2><ul>
<li>Nothing was installed, started or run to write it: bagcheck only read files.</li>
<li>Token figures are estimates, at about 3 characters per token.</li>
<li>Matches with your rules are evidence for you or Claude to judge; bagcheck does not decide.${installed}</li></ul></div>
<nav class="contents" aria-label="Contents"><h2>What is in this leaflet</h2><ol>
<li><a href="#cost">What it brings and costs</a></li><li><a href="#listing">Your skill listing</a></li>
<li><a href="#fit">How it fits what you have</a></li><li><a href="#runs">What runs on its own</a></li>
<li><a href="#map">Where each piece acts</a></li><li><a href="#other">Other information</a></li></ol></nav></div>`;
}

/** What the install does to the listing: only the entries it adds to the ones already over budget. */
function listingClause(b: BudgetFinding | undefined, where: string): string {
  if (b === undefined) return '';
  const added = b.combinedWithoutDescription - b.existingWithoutDescription;
  if (added > 0) return ` ${where}, <span class="red">about ${plural(added, 'more listing entry', 'more listing entries')} would lose ${added === 1 ? 'its' : 'their'} description</span>.`;
  if (b.existingWithoutDescription === 0) return ` ${where}, your skill listing keeps every description.`;
  return ` ${where}, it adds nothing to the ${num(b.existingWithoutDescription)} listing entries that already lose their description.`;
}

function verdict(report: FitReport, cost: Totals): string {
  const user = report.budget.find((x) => x.project === null && x.window === '200K');
  const worst = report.budget
    .filter((x) => x.project !== null && x.window === '200K')
    .sort((a, b) => b.combinedWithoutDescription - b.existingWithoutDescription - (a.combinedWithoutDescription - a.existingWithoutDescription))[0];
  const userAdded = user === undefined ? 0 : user.combinedWithoutDescription - user.existingWithoutDescription;
  const worstAdded = worst === undefined ? 0 : worst.combinedWithoutDescription - worst.existingWithoutDescription;
  const project = worst !== undefined && worstAdded > userAdded ? listingClause(worst, `In ${esc(worst.project?.split(/[\\/]/).pop() ?? '')}, with its own skills`) : '';
  const servers = cost.mcp + cost.lsp > 0 ? ', plus what its servers load, not measured' : '';
  const hooks = cost.hooks.count > 0
    ? ` It brings <span class="red">${plural(cost.hooks.count, 'hook')}</span> that ${cost.hooks.count === 1 ? 'runs' : 'run'} on ${cost.hooks.count === 1 ? 'its' : 'their'} own.`
    : ' It brings no hooks.';
  const overlaps = report.overlaps.length > 0
    ? ` ${plural(report.overlaps.length, 'piece')} ${report.overlaps.length === 1 ? 'overlaps' : 'overlap'} with what you have.`
    : ' Nothing overlaps with what you have.';
  const n = report.notApplying.length;
  const stacks = report.projects.length > 0 && n > 0 ? ` ${plural(n, 'piece')} ${n === 1 ? 'is' : 'are'} for stacks none of your projects use.` : '';
  return `<p class="verdict">Installed whole, it adds <b>about ${num(cost.tokensPerTurn)} tokens to every turn</b>${servers}.${listingClause(user, 'In a 200K window')}${project}${hooks}${overlaps}${stacks}</p>`;
}

function costSection(report: FitReport, cost: Totals): string {
  const rows: Array<[string, number, number | null, string]> = [
    ['Skills', cost.skills.count, cost.skills.tokensPerTurn, 'Name and description every turn; the body when used'],
    ['Commands', cost.commands.count, cost.commands.tokensPerTurn, 'Listed with the skills'],
    ['Subagents', cost.agents.count, cost.agents.tokensPerTurn, 'Name and description every turn'],
    ['Hooks', cost.hooks.count, 0, 'Run outside the model, on your machine'],
    ['MCP servers', cost.mcp, null, 'Tool schemas load at start unless deferred'],
    ['LSP servers', cost.lsp, null, 'Language servers for code diagnostics'],
  ];
  const max = Math.max(...rows.map((r) => r[2] ?? 0));
  const body = rows
    .filter((r) => r[1] > 0)
    .map(([k, n, t, w]) => `<tr><td><b>${k}</b><br><span class="note">${w}</span></td><td class="num">${num(n)}</td><td class="num">${t === null ? '<span class="muted">not measured</span>' : t === 0 ? '0' : `~${num(t)}`}</td><td class="bar">${t === null ? '' : bar(t, max)}</td></tr>`)
    .join('');
  const rules = cost.rulesIfCopied.count > 0
    ? `<p class="note">The plugin also carries ${plural(cost.rulesIfCopied.count, 'rule file')}. Claude Code does not load them; an install script may copy them, which would add about ${num(cost.rulesIfCopied.tokensPerTurn)} tokens per turn.</p>`
    : '';
  return `<section id="cost"><h2><span class="n">1.</span>What ${title(report)} brings and what it costs</h2>
<div class="two wide"><div>${verdict(report, cost)}</div><div><table><thead><tr><th>Each install contains</th><th class="num">Count</th><th class="num">Tokens per turn</th><th class="bar"><span class="muted">share</span></th></tr></thead><tbody>${body || '<tr><td colspan="4">Nothing Claude Code loads.</td></tr>'}</tbody></table>${rules}</div></div></section>`;
}

/** How many entries keep their description and how many lose it. Which ones lose it is not known. */
function dotGrid(b: BudgetFinding): string {
  const total = b.existingEntries + b.candidateEntries;
  if (total === 0) return '';
  const per = Math.max(1, Math.ceil(total / MAX_DOTS));
  const count = Math.ceil(total / per);
  const lost = Math.ceil(b.combinedWithoutDescription / per);
  const rows = Math.ceil(count / DOT_COLUMNS);
  const circles: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const x = (i % DOT_COLUMNS) * 12 + 6;
    const y = Math.floor(i / DOT_COLUMNS) * 12 + 6;
    circles.push(i < count - lost ? `<circle cx="${x}" cy="${y}" r="4.5" fill="${INK}"/>` : `<circle cx="${x}" cy="${y}" r="3.75" fill="none" stroke="${RED}" stroke-width="1.5"/>`);
  }
  const label = `${num(total)} listing entries, ${num(b.combinedWithoutDescription)} without description`;
  return `<div class="dots"><svg viewBox="0 0 ${DOT_COLUMNS * 12} ${rows * 12}" role="img" aria-label="${label}">${circles.join('')}</svg></div>${per > 1 ? `<p class="note">Each dot is ${num(per)} entries.</p>` : ''}`;
}

function listingSection(report: FitReport): string {
  const user = report.budget.filter((b) => b.project === null);
  if (user.length === 0) return '';
  const windows = user.map((b) => {
    const added = b.combinedWithoutDescription - b.existingWithoutDescription;
    return `<h3>In a ${b.window} window, with a listing budget of ${num(b.budgetChars)} characters</h3>
<p>You have ${plural(b.existingEntries, 'entry', 'entries')} (${num(b.existingWithoutDescription)} without description); this install adds ${num(b.candidateEntries)}. Together, <span class="${added > 0 ? 'red-b' : ''}">${num(b.combinedWithoutDescription)} would have no description</span>.</p>${dotGrid(b)}`;
  });
  const dot = (fill: string, stroke = 'none'): string => `<svg viewBox="0 0 10 10" aria-hidden="true"><circle cx="5" cy="5" r="4" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/></svg>`;
  return `<section id="listing"><h2><span class="n">2.</span>Before you install: your skill listing</h2>
<p>Every turn, Claude Code lists each skill and command by name and description, within a budget of 1% of the context window. Entries past the budget keep only their name. In the skill-dose-bench study (github.com/greyngs/skill-dose-bench), skills without a description were used in 19% of runs instead of 100%.</p>
${windows.join('')}<ul class="legend"><li>${dot(INK)}Keeps its description</li><li>${dot('none', RED)}Loses it</li></ul>
<p class="note">Your user-level skills and commands, with this install added. The dots show how many lose their description, not which: that depends on the order Claude Code lists them in. Projects with their own skills can lose more.</p></section>`;
}

const REASON: Record<Overlap['reason'], string> = {
  'same-name': 'Same name',
  'similar-name': 'Similar name',
  'similar-description': 'Similar description',
  'same-hook': 'Same event and tools; both would run',
  'same-mcp-name': 'Same server name',
};

/** Hooks on an event where the user already runs hooks: one line per event, since both always run. */
function hookOverlapNote(hooks: readonly Overlap[]): string {
  if (hooks.length === 0) return '';
  const byEvent = new Map<string, Set<string>>();
  for (const o of hooks) {
    const event = o.candidate.name.split(' ')[0] ?? '';
    byEvent.set(event, (byEvent.get(event) ?? new Set()).add(o.candidate.name.split(' ').slice(1).join(' ')));
  }
  const items = [...byEvent].map(([event, names]) => `<li><b>${esc(event)}</b>: ${[...names].slice(0, MAX_NAMES).map(esc).join(', ')}${names.size > MAX_NAMES ? ', …' : ''}</li>`);
  return `<p>${plural(hooks.length, 'hook overlap')}: these hooks fire on events and tools where you already run hooks. Both would run, one after the other.</p><ul class="note">${items.join('')}</ul>`;
}

function overlapTable(all: readonly Overlap[]): string {
  if (all.length === 0) return '<p>Nothing overlaps with what you have.</p>';
  const overlaps = all.filter((o) => o.reason !== 'same-hook');
  const hooks = hookOverlapNote(all.filter((o) => o.reason === 'same-hook'));
  if (overlaps.length === 0) return hooks;
  const rows = overlaps.slice(0, MAX_ROWS).map((o) => {
    const score = o.score === null ? '' : `, ${Math.round(o.score * 100)}% alike`;
    return `<tr><td>${o.candidate.kind} ${pieceName(o.candidate.name, o.candidate.plugin)}</td><td>${o.existing.kind} ${pieceName(o.existing.name, o.existing.plugin)}<br><span class="note">${esc(originLabel(o.existing.origin))}</span></td><td>${REASON[o.reason]}${score}<br><span class="review">${o.certainty}</span></td></tr>`;
  });
  return `<table><thead><tr><th>In this install</th><th>What you have</th><th>Why</th></tr></thead><tbody>${rows.join('')}</tbody></table>${more(overlaps.length, MAX_ROWS, 'overlap')}${hooks}`;
}

function notApplyingList(report: FitReport): string {
  if (report.projects.length === 0) return '<p class="note">No projects were found, so stacks were not compared. Pass <code>--project &lt;folder&gt;</code>.</p>';
  if (report.notApplying.length === 0) return '<p>Every piece that names a stack names one your projects use.</p>';
  const groups = new Map<string, NotApplying[]>();
  for (const n of report.notApplying) {
    const key = n.mentions.join(', ');
    const group = groups.get(key) ?? [];
    group.push(n);
    groups.set(key, group);
  }
  const sorted = [...groups].sort((a, b) => b[1].length - a[1].length);
  const rows = sorted.slice(0, MAX_ROWS).map(([stacks, g]) =>
    `<tr><td><b>${esc(stacks)}</b></td><td class="num">${num(g.length)}</td><td>${g.slice(0, MAX_NAMES).map((n) => `${n.piece.kind === 'plugin' ? 'plugin ' : ''}${pieceName(n.piece.name, n.piece.plugin)}`).join(', ')}${g.length > MAX_NAMES ? `, …${num(g.length - MAX_NAMES)} more` : ''}</td></tr>`);
  return `<p>Your projects use ${report.userStacks.map(esc).join(', ') || 'no stack bagcheck knows'}.</p><table><thead><tr><th>Stack</th><th class="num">Pieces</th><th>Names</th></tr></thead><tbody>${rows.join('')}</tbody></table>${more(sorted.length, MAX_ROWS, 'stack')}`;
}

function topics(clashes: readonly ClashEvidence[]): string {
  if (clashes.length === 0) return '<p>None of its pieces speak about a topic your instructions cover.</p>';
  const byTopic = new Map<string, ClashEvidence[]>();
  for (const c of clashes) {
    const group = byTopic.get(c.topic) ?? [];
    group.push(c);
    byTopic.set(c.topic, group);
  }
  const rows = [...byTopic.values()].slice(0, MAX_ROWS).map((g) => {
    const first = g[0];
    if (first === undefined) return '';
    const quotes = first.ruleLines.map((r) => `<p class="quote">You say: “${esc([...r.line].length > MAX_QUOTE_CHARS ? `${[...r.line].slice(0, MAX_QUOTE_CHARS).join('')}…` : r.line)}” <span class="muted">${esc(r.source)}</span></p>`).join('');
    return `<tr><td><b>${esc(first.label)}</b><br><span class="review">For review</span></td><td>${g.slice(0, MAX_NAMES).map((c) => pieceName(c.piece.name, c.piece.plugin)).join(', ')}${g.length > MAX_NAMES ? `, …${num(g.length - MAX_NAMES)} more` : ''}${quotes}</td></tr>`;
  });
  return `<p>Lines on the same topic as your rules. They may agree or clash: <code>/bagcheck:check</code> has Claude read both and judge.</p><table><thead><tr><th>Topic</th><th>Pieces that mention it, and your line</th></tr></thead><tbody>${rows.join('')}</tbody></table>${more(byTopic.size, MAX_ROWS, 'topic')}`;
}

function fitSection(report: FitReport): string {
  return `<section id="fit"><h2><span class="n">3.</span>How it fits what you already have</h2>
<h3>Overlaps</h3>${overlapTable(report.overlaps)}
<h3>Pieces for stacks you do not use</h3>${notApplyingList(report)}
<h3>Topics your instructions also cover</h3>${topics(report.clashes)}</section>`;
}

function hookFlags(h: HookSummary): string {
  const flags: Array<[boolean, string, boolean]> = [
    [h.downloads, 'downloads', true],
    [h.inlineCode, 'inline code', true],
    [h.chained, 'chained commands', false],
    [h.reach === 'every-tool-call', 'every tool call', false],
    [h.usesModel, 'asks a model', false],
    [h.async, 'async', false],
  ];
  const on = flags.filter(([is]) => is).map(([, label, red]) => `<span class="flag${red ? ' red' : ''}">${label}</span>`);
  return `${on.join('')}${h.timeoutSec === null ? '' : `<span class="note">timeout ${num(h.timeoutSec)} s</span>`}`;
}

function hooksTable(plugins: readonly PluginInspection[], isMarket: boolean): string {
  const hooks = plugins.flatMap((p) => p.hooks.map((h) => ({ h, plugin: isMarket ? p.name : undefined })));
  const rows = hooks.slice(0, MAX_ROWS).map(({ h, plugin }) =>
    `<tr><td><b>${esc(h.event)}</b>${h.matcher ? ` <code>${esc(h.matcher)}</code>` : ''}<br><span class="note">${esc(h.when)}</span></td><td>${pieceName(h.label, plugin)}<br><span class="path">${esc(h.script ?? h.source)}</span></td><td>${hookFlags(h)}</td></tr>`);
  return `<table><thead><tr><th>When</th><th>What it runs</th><th>Look closer</th></tr></thead><tbody>${rows.join('')}</tbody></table>${more(hooks.length, MAX_ROWS, 'hook')}`;
}

function serverRows(servers: readonly ServerSummary[]): string {
  if (servers.length === 0) return '';
  const rows = servers.slice(0, MAX_ROWS).map((s) =>
    `<tr><td><b>${esc(s.name)}</b> <span class="muted">${s.kind.toUpperCase()}</span></td><td>${s.transport}${s.command ? `: <code>${esc(s.command)}</code>` : s.host ? `: ${esc(s.host)}` : ''}</td><td>${s.envVars.length > 0 ? s.envVars.map((v) => `<code>${esc(v)}</code>`).join(' ') : '<span class="muted">none</span>'}</td></tr>`);
  return `<h3>Servers it starts</h3><table><thead><tr><th>Server</th><th>How it runs</th><th>Reads these variables</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
}

function runsSection(report: FitReport): string {
  const plugins = report.candidate.plugins;
  const hooks = plugins.flatMap((p) => p.hooks);
  const servers = plugins.flatMap((p) => [...p.mcp, ...p.lsp]);
  const scripts = plugins.flatMap((p) => p.installScripts);
  const count = (pick: (h: HookSummary) => boolean): number => hooks.filter(pick).length;
  const summary = hooks.length === 0
    ? 'No hooks: nothing runs without being asked.'
    : `${plural(hooks.length, 'hook')}: ${num(count((h) => h.reach === 'every-tool-call'))} on every tool call, ${num(count((h) => h.downloads))} download, ${num(count((h) => h.inlineCode))} carry inline code, ${num(count((h) => h.chained))} chain commands.`;
  const extra = [servers.length > 0 ? plural(servers.length, 'server') : '', scripts.length > 0 ? plural(scripts.length, 'install script') : ''].filter((x) => x !== '');
  const warn = `<svg viewBox="0 0 16 14" aria-hidden="true"><path d="M8 1 15 13H1Z" fill="none" stroke="${RED}" stroke-width="1.6" stroke-linejoin="round"/><path d="M8 5.5v3.5M8 10.5v1" stroke="${RED}" stroke-width="1.6"/></svg>`;
  return `<section id="runs"><h2><span class="n">4.</span>What runs on its own</h2>
<div class="warnbox"><h3>${warn}Hooks cost no tokens, but they run commands on your machine with your permissions.</h3>
<p>${summary}${extra.length > 0 ? ` It also starts or carries ${extra.join(' and ')}.` : ''}</p></div>
${hooks.length > 0 ? `<h3>Hooks</h3>${hooksTable(plugins, report.candidate.kind === 'marketplace')}` : ''}
${serverRows(servers)}
${scripts.length > 0 ? `<h3>Install scripts (listed, never run)</h3><p>${scripts.map((x) => `<code>${esc(x)}</code>`).join(', ')}</p>` : ''}
<p class="note">Server arguments, header values and environment values are never read into this leaflet; only names.</p></section>`;
}

function mapSide(entries: readonly MapEntry[], cls: 'yours' | 'theirs', heading: string): string {
  if (entries.length === 0) return '';
  const items = entries.map((e) => {
    const names = e.names.map(esc).join(', ') + (e.unique > e.names.length ? `, and ${num(e.unique - e.names.length)} more` : '');
    return `<li><span class="k">${esc(e.label)} · ${num(e.count)}</span>${names}<span class="w">${esc(e.where)}</span></li>`;
  });
  return `<p class="sidehead ${cls === 'yours' ? 'yours' : ''}">${heading}</p><ul class="side ${cls}">${items.join('')}</ul>`;
}

function mapSection(report: FitReport): string {
  const stops: Stop[] = turnMap(report.yours, summaryOfInspection(report.candidate));
  const cells = stops.map((s, i) => {
    const body = mapSide(s.candidate, 'theirs', 'From this install') + mapSide(s.yours, 'yours', 'Yours today');
    return `<div class="stop"><h3><span class="n">${i + 1}</span>${esc(s.title)}</h3><p>${esc(s.text)}</p>${body || '<p class="empty">Nothing acts here.</p>'}</div>`;
  });
  return `<section id="map"><h2><span class="n">5.</span>Where each piece acts during a turn</h2>
<p>One turn, from the moment you open a session. In black, what this install would add; in grey, what you already have on in every session.</p>
<div class="route">${cells.join('')}</div></section>`;
}

function otherSection(report: FitReport): string {
  const projects = report.projects.length === 0
    ? '<p>No projects were found in Claude Code\'s history.</p>'
    : `<table><thead><tr><th>Project</th><th>Stacks</th></tr></thead><tbody>${report.projects.slice(0, MAX_ROWS).map((p) => `<tr><td class="path">${esc(p.path)}</td><td>${p.stacks.map(esc).join(', ') || '<span class="muted">no stack marker</span>'}</td></tr>`).join('')}</tbody></table>`;
  const warnings = report.warnings.length === 0 ? '' : `<h3>Warnings while reading</h3><ul>${report.warnings.slice(0, MAX_ROWS).map((w) => `<li class="note">${esc(w)}</li>`).join('')}</ul>${more(report.warnings.length, MAX_ROWS, 'warning')}`;
  return `<section id="other"><h2><span class="n">6.</span>Other information</h2>
<div class="two"><div><h3>Projects compared</h3>${projects}</div><div>${warnings || '<h3>Warnings while reading</h3><p>None.</p>'}
<h3>How these figures were made</h3><p class="note">Tokens per turn: characters of each listing entry divided by 3. Listing budget: 1% of the context window at 4 characters per token, as Claude Code counts it. Overlaps compare names and descriptions by shared words. Nothing in this leaflet was sent anywhere.</p></div></div></section>`;
}

/** The fit report as one self-contained HTML page: no script, no network, every read value escaped. */
export function renderFitHtml(report: FitReport, generatedAt: Date): string {
  const cost = sumCosts(report.candidate.plugins.map((p) => costOf(p)));
  const csp = contentSecurityPolicy(STYLE);
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${title(report)}: bagcheck leaflet</title>
<style>${STYLE}</style></head>
<body><main class="sheet">
${head(report)}${costSection(report, cost)}${listingSection(report)}${fitSection(report)}${runsSection(report)}${mapSection(report)}${otherSection(report)}
<footer class="foot"><span>This leaflet was written by bagcheck on ${generatedAt.toISOString().slice(0, 10)}, reading files only.</span><span>This page lists your local folders and quotes lines of your own rules: check it before you share it.</span></footer>
</main></body></html>
`;
}
