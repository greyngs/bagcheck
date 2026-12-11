import path from 'node:path';
import type { HavePiece, KitPiece, StartPlugin, StartReport } from '../start/start.ts';
import { contentSecurityPolicy, esc, MAX_ROWS, more as moreOf } from './html.ts';
import { STYLE } from './html-style.ts';
import { plural } from './text.ts';

/** What the start page adds to the leaflet's style: three columns and a folder tree. Part of the one hashed style block. */
const START_STYLE = `
.map{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));border-top:1.5px solid var(--ink)}
.map .stop h3{font-size:15px}
.map .stop>p{min-height:3.6em}
.map .where{display:block;font-family:var(--mono);font-size:11.5px;color:var(--grey);margin:0 0 10px;overflow-wrap:anywhere}
.map .side.proposed>li{padding-left:8px;border-left:3px solid var(--ink)}
pre.tree{margin:0 0 12px;padding:16px 20px;border:2px solid var(--ink);font:12.5px/1.55 var(--mono);overflow-x:auto;white-space:pre}
.tree .add{font-weight:700}
.tree .dim{color:var(--grey)}
.tree .root{font-weight:700;display:inline-block;margin-top:8px}
.tree .root:first-child{margin-top:0}
@media (max-width:860px){.map{grid-template-columns:minmax(0,1fr)}}
`;
const PAGE_STYLE = STYLE + START_STYLE;

const MAX_LISTED = 12;
const more = (total: number, shown: number, what: string): string => moreOf(total, shown, what, 'bagcheck start --json');
const projectName = (dir: string): string => esc(path.basename(dir));
const stacksOf = (s: readonly string[]): string => (s.length === 0 ? 'no stack' : s.join(', '));

interface Page {
  readonly report: StartReport;
  readonly home: string;
}

function tilde(page: Page, dir: string): string {
  const inHome = dir === page.home || dir.startsWith(page.home + path.sep);
  return esc(inHome ? `~${dir.slice(page.home.length)}` : dir);
}

const list = (items: readonly string[], empty: string, cls = ''): string =>
  items.length === 0 ? `<p class="empty">${empty}</p>` : `<ul class="side ${cls}">${items.join('')}</ul>`;
const item = (kind: string, name: string, note: string): string => `<li><span class="k">${esc(kind)} ${esc(name)}</span><span class="w">${note}</span></li>`;

function haveItem(p: HavePiece): string {
  return item(p.kind, p.name, esc(stacksOf(p.stacks)));
}

function kitItem(p: KitPiece): string {
  const uses = p.uses === null ? 'not counted' : plural(p.uses, 'use');
  return item(p.kind, p.name, `from ${projectName(p.project)}: ${esc(uses)}`);
}

function pluginItem(p: StartPlugin): string {
  return item('plugin', p.name, `${p.scope === 'user' ? 'global' : 'this project'}: ${esc(p.scopeWhy)}`);
}

function head(page: Page): string {
  const { target } = page.report;
  return `<div class="top"><span>Package leaflet: a new project</span><span>bagcheck, read only</span></div>
<h1>${projectName(target.path)}</h1>
<p class="sub">${esc(stacksOf(target.stacks))} · <code>${tilde(page, target.path)}</code> · ${plural(page.report.siblings.length, 'project')} of the same stacks</p>
<div class="intro"><div class="readme"><h2>This leaflet shows where each piece would live.</h2><ul>
<li><b>Global</b> (<code>~/.claude</code>) loads in every project you open, and costs tokens in each one.</li>
<li><b>This project</b> (<code>.claude/</code> in its folder) loads only here, and travels with the repository when it is committed.</li>
<li>Nothing was written or installed: bagcheck only read files. Token figures are estimates.</li>${page.report.hasHistory ? '' : '<li>No earlier sessions or projects of the same stacks were found, so there is nothing to compare with yet: this is a first CLAUDE.md and plugins for its stacks.</li>'}</ul></div>
<nav class="contents" aria-label="Contents"><h2>What is in this leaflet</h2><ol>
<li><a href="#map">Where things live</a></li><li><a href="#tree">The folders</a></li><li><a href="#plugins">Plugins and their scope</a></li><li><a href="#other">Other information</a></li></ol></nav></div>`;
}

function mapSection(page: Page): string {
  const { report } = page;
  const { target } = report;
  const global = report.have.slice(0, MAX_LISTED).map(haveItem);
  const own = [
    ...(target.hasInstructions ? [item('file', 'CLAUDE.md', 'its instructions')] : []),
    ...target.own.map((spec) => {
      const [kind, ...name] = spec.split(':');
      return item(kind ?? 'piece', name.join(':'), 'in its .claude');
    }),
    ...target.plugins.map((p) => item('plugin', p.key, `${p.scope} scope`)),
  ];
  const proposed = [
    ...(target.claudeMdDraft === null ? [] : [item('file', 'CLAUDE.md', 'a first draft, from its commands')]),
    ...report.pieces.slice(0, MAX_LISTED).map(kitItem),
    ...(report.plugins ?? []).filter((p) => p.named).map(pluginItem),
  ];
  return `<section id="map"><h2><span class="n">1.</span>Where things live</h2>
<div class="map">
<div class="stop"><h3><span class="n">A</span>Global</h3><span class="where">~/.claude</span><p>Already on in every project, so there is nothing to add.</p>
${list(global, 'Nothing global is about this project\'s stacks.', 'yours')}${more(report.have.length, MAX_LISTED, 'piece')}</div>
<div class="stop"><h3><span class="n">B</span>This project</h3><span class="where">${tilde(page, target.path)}</span><p>What its own folder already holds.</p>
${list(own, 'Nothing yet: it starts empty.', 'theirs')}</div>
<div class="stop"><h3><span class="n">C</span>Proposed</h3><span class="where">would go in this project's folder</span><p>Pieces your similar projects used, and plugins named for its stacks.</p>
${list(proposed, 'Nothing to propose.', 'proposed')}${more(report.pieces.length, MAX_LISTED, 'piece')}</div>
</div></section>`;
}

const FOLDERS: Record<string, string> = { skill: 'skills', command: 'commands', agent: 'agents', rule: 'rules' };

/** The same data as the columns, laid out as the folders Claude Code reads. A leading + marks what would be added. */
function treeSection(page: Page): string {
  const { report } = page;
  const { target } = report;
  const lines: string[] = [];
  const row = (indent: number, text: string, cls: 'add' | 'dim' | '' = ''): void => {
    const body = esc(text);
    lines.push(`${' '.repeat(indent)}${cls === '' ? body : `<span class="${cls}">${body}</span>`}`);
  };
  const kindRows = (indent: number, items: ReadonlyArray<{ kind: string; name: string }>, mark: '' | '+ ', cls: 'add' | ''): void => {
    for (const [kind, folder] of Object.entries(FOLDERS)) {
      const names = items.filter((i) => i.kind === kind).map((i) => i.name);
      if (names.length === 0) continue;
      row(indent, `${mark}${folder}/`, cls);
      for (const name of names.slice(0, MAX_LISTED)) row(indent + 2, `${mark}${name}`, cls);
      if (names.length > MAX_LISTED) row(indent + 2, `…and ${names.length - MAX_LISTED} more`, 'dim');
    }
  };
  lines.push('<span class="root">~/.claude/  (global: every project)</span>');
  // The same pieces as column A, so the two views agree.
  const shown = report.have.slice(0, MAX_LISTED);
  kindRows(2, shown.filter((p) => p.kind in FOLDERS), '', '');
  const globalPlugins = shown.filter((p) => p.kind === 'plugin');
  if (globalPlugins.length > 0) {
    row(2, 'plugins (user scope)/');
    for (const p of globalPlugins) row(4, p.name);
  }
  const servers = shown.filter((p) => p.kind === 'mcp');
  if (servers.length > 0) {
    row(2, 'MCP servers (in ~/.claude.json)/');
    for (const p of servers) row(4, p.name);
  }
  if (report.have.length > shown.length) row(2, `…and ${report.have.length - shown.length} more`, 'dim');
  lines.push(`<span class="root">${tilde(page, target.path)}/  (this project)</span>`);
  if (target.hasInstructions) row(2, 'CLAUDE.md');
  if (target.claudeMdDraft !== null) row(2, '+ .claude/CLAUDE.md', 'add');
  const own = target.own.map((spec) => {
    const [kind, ...name] = spec.split(':');
    return { kind: kind ?? '', name: name.join(':') };
  });
  const proposed = report.pieces.slice(0, MAX_LISTED);
  const folders = new Set([...own, ...proposed].map((p) => p.kind));
  if (own.length > 0 || proposed.length > 0) row(2, '.claude/');
  if (folders.size > 0) {
    kindRows(4, own, '', '');
    kindRows(4, proposed, '+ ', 'add');
  }
  // Plugin installs are set in settings files, not held in .claude/ folders; a local one is private to the user.
  if (target.plugins.length > 0) {
    row(2, 'plugins installed for this folder alone/');
    for (const p of target.plugins) row(4, `${p.key} (${p.scope === 'local' ? 'local: only you' : 'project: shared'})`);
  }
  return `<section id="tree"><h2><span class="n">2.</span>The folders</h2>
<p>The same pieces as folders. A line starting with <b>+</b> is only a proposal: nothing has been written.</p>
<pre class="tree">${lines.join('\n')}</pre></section>`;
}

function pluginsSection(report: StartReport): string {
  const plugins = report.plugins;
  if (plugins === null) return `<section id="plugins"><h2><span class="n">3.</span>Plugins and their scope</h2><p>The plugin marketplace could not be read; see the warnings below.</p></section>`;
  const rows = plugins.slice(0, MAX_ROWS).map((p) =>
    `<tr><td><b>${esc(p.name)}</b>${p.named ? ' <span class="flag">named for the stack</span>' : ' <span class="review">matched by words</span>'}<br><span class="muted">${esc(p.description)}</span></td>`
    + `<td>${p.scope === 'user' ? 'Global' : 'This project'}<br><span class="note">${esc(p.scopeWhy)}</span></td><td><code>${esc(p.installAt)}</code></td></tr>`);
  const body = rows.length === 0
    ? '<p>No plugin in the marketplace copy is about these stacks and missing from your setup.</p>'
    : `<table><thead><tr><th>Plugin</th><th>Install it for</th><th>Command</th></tr></thead><tbody>${rows.join('')}</tbody></table>${more(plugins.length, MAX_ROWS, 'plugin')}`;
  return `<section id="plugins"><h2><span class="n">3.</span>Plugins and their scope</h2>
<p>A plugin installed <b>globally</b> loads in every project; one installed for <b>this project</b> loads only here. bagcheck suggests global only when every one of your projects is about the plugin's stacks. It is a hint: the match is by words, so judge each plugin.</p>${body}</section>`;
}

function otherSection(page: Page): string {
  const { report } = page;
  const siblings = report.siblings.length === 0
    ? '<p>No project of yours shares its stacks.</p>'
    : `<table><thead><tr><th>Project</th><th>Shares</th></tr></thead><tbody>${report.siblings.slice(0, MAX_ROWS).map((s) => `<tr><td class="path">${tilde(page, s.path)}</td><td>${esc(s.shared.join(', '))}</td></tr>`).join('')}</tbody></table>`;
  const warnings = report.warnings.length === 0 ? '<p>None.</p>' : `<ul>${report.warnings.slice(0, MAX_ROWS).map((w) => `<li class="note">${esc(w)}</li>`).join('')}</ul>${more(report.warnings.length, MAX_ROWS, 'warning')}`;
  return `<section id="other"><h2><span class="n">4.</span>Other information</h2>
<div class="two"><div><h3>Projects of the same stacks</h3>${siblings}</div><div><h3>Warnings while reading</h3>${warnings}
<h3>How these were chosen</h3><p class="note">Global pieces: those of ~/.claude (and its plugins) about this project's stacks or none. Proposed pieces: those of your projects of the same stacks, most used first, from ${plural(report.window.sessions, 'transcript')} Claude Code keeps. Only names and counts were read. Nothing in this leaflet was sent anywhere.</p></div></div></section>`;
}

/** The start proposal as one self-contained HTML page: no script, no network, every read value escaped. */
export function renderStartHtml(report: StartReport, generatedAt: Date, home: string): string {
  const page: Page = { report, home };
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy(PAGE_STYLE)}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>A new project: bagcheck leaflet</title>
<style>${PAGE_STYLE}</style></head>
<body><main class="sheet">
${head(page)}${mapSection(page)}${treeSection(page)}${pluginsSection(report)}${otherSection(page)}
<footer class="foot"><span>This leaflet was written by bagcheck on ${generatedAt.toISOString().slice(0, 10)}, reading files only.</span><span>This page lists your local folders and projects: check it before you share it.</span></footer>
</main></body></html>
`;
}
