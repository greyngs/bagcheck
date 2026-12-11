# bagcheck: guide for the next contributor

The README is for users; this file is for whoever continues the work, human or agent.

## What and why

Claude Code lets people add skills, plugins, hooks, subagents and MCP servers, but its own screens say little
about what each one does or costs. People install whole bundles from recommendations (ECC: 314 skills, 71
subagents, 98 commands, 27 hooks) without knowing what they carry. The owner's study
(`github.com/greyngs/skill-dose-bench`) showed the cost: past the skill listing budget, descriptions are
dropped and the agent stops using those skills (19% instead of 100%), and 300 skills make tasks cost ×1.34 to
×2.02.

This project replaces `agent-rpg` (an RPG character sheet of the setup), which the owner found hard to read
and only diagnostic. The owner keeps the full vision in a private document, outside the repo; the phases below
sum it up.

## Phases

1. **Inspector** (done): read a plugin, marketplace or folder; report contents, cost per turn, hooks,
   servers. `src/inspect/`, `src/report/text.ts`, `src/cli.ts`.
2. **Fit with you** (first version): read the user's setup and project stacks; flag overlaps, clashes with
   their rules, and pieces that do not apply. `src/fit/`, `src/report/fit-text.ts`. Projects come from Claude
   Code's history, not from a folder layout. Rule clashes are evidence only (lines on the same topic); the
   `/bagcheck:check` skill (`plugin/skills/check/SKILL.md`, manifest in `plugin/.claude-plugin/`) has Claude judge
   them and recommend. The skill runs `plugin/dist/bagcheck.mjs` (`npm run build`, esbuild), because a git install has no `node_modules`;
   rebuild it after any change in `src/`. It is the one build output committed, by the owner's choice: its first
   line holds a hash of `src/` and `package-lock.json` (`scripts/source-hash.ts`), and `test/dist.test.ts` fails
   when it is stale. The marketplace is `.claude-plugin/marketplace.json`; its plugin is `plugin/`, apart from the
   sources: Claude Code installs npm packages for a plugin whose root has `package.json` and a lockfile, and copies
   only the plugin folder, so keeping them apart makes an install ~800 KB instead of 90 MB of dev tools.
   `plugin/LICENSE` carries the licenses of the packages the bundle includes (zod, yaml); update it if that changes.
3. **HTML view** (first version): `bagcheck view` writes the fit as one page, styled as a medicine package
   leaflet (`src/report/html.ts`, `html-style.ts`, `turn-map.ts`; product notes in PRODUCT.md). No script; a
   CSP pins the one style block by hash and blocks the network. Every read value goes through `esc()`.
4. **Take pieces** (first version): `bagcheck take` plans the copy of skills, commands, subagents and rules
   (`src/take/`), with a fingerprint that `--apply` must repeat; `/bagcheck:take` shows the plan and applies it
   after a yes. Files are created with `wx`, never overwritten, rolled back on failure, and recorded in
   `bagcheck/taken.json`. MCP servers (`mcp:<name>`, `src/take/mcp.ts`) are added to the project's `.mcp.json`
   only: existing entries are never changed, the file must still hash as planned, a `.bak` copy is kept, and it
   is put back (only if it still holds what bagcheck wrote) if a later step fails. Env values must be exactly
   `${VAR}` and headers `${VAR}` with an optional auth scheme; credential options with literal values, key-like
   text and URLs with a password or query are refused (a heuristic, so the plan shows the whole entry and says
   where each variable goes); servers that run files from their plugin are refused. For `--to user` the plan prints `claude mcp add-json --scope user` for the user
   to run: bagcheck never writes `~/.claude.json`. The take plan shows server args (the user approves them), unlike
   reports (rule 3). Hooks (`[plugin/]hooks`, `src/take/hooks.ts`) are taken all of a plugin's at once: groups are
   appended to `settings.local.json` (project) or `~/.claude/settings.json` (user) through the same config edit
   (`src/take/config.ts`), and the files they run are copied to `<base>/hooks/<plugin>/`, keeping their place
   relative to the plugin root so relative imports hold; commands point at them through `${CLAUDE_PROJECT_DIR}`
   (quoted where the command did not quote it; refused inside single quotes) or, for the user, the copy's own path
   (refused if a shell would split it). A ref must be strictly inside the plugin (`/..` is refused). Downloads (in
   the command or the scripts it runs), `CLAUDE_PLUGIN_DATA`, scripts reading `CLAUDE_PLUGIN_ROOT`, key-like text,
   unknown events, types and keys per hook type, and hook files outside the plugin folder are refused. Nothing under the target `.claude` may be a link; the check runs before each write, but Node has no
   `openat`, so a second local process swapping a folder between check and write is an accepted gap.
   `take --undo` (`src/take/undo.ts`) plans from the record and removes only files that are plain absolute paths
   below a piece folder (`skills/`, `commands/`, `agents/`, `rules/`, `hooks/`) of the target `.claude`, with no link
   on the way (checked again before each move, and the moved file hashed again), that still hash as recorded, and entries (a server, hook groups by their hash) from the two config files take would
   have written, never from a path the record names otherwise: the record is a file in the project, so a cloned
   one is untrusted. Files are moved aside, config files edited (with a backup), the record rewritten, and only
   then the moved files deleted; any failure before that puts them back. Shared writes are in `src/take/write.ts`.
5. **Plan and review** (first version): `bagcheck review` reads the user's own setup (`src/review/`) and says
   where each piece belongs: the base (`~/.claude`) when every project uses it, a profile (the projects of its
   stacks, or that called it) or none. Uses come from the sessions Claude Code keeps (`usage.ts`: only lines with
   a tool call or a typed command are parsed, and only names, counts and the session folder are kept); rules and
   hooks are not measured. Subagent runs (`<session>/subagents/`) are read too, newest first, within byte caps.
   A call in a project that has its own piece of that name is not credited to the user's piece. Duplicates reuse
   `fit/overlap.ts` on the setup against itself. `bagcheck plan` writes the proposal as `setup.json` (new file,
   a private temp folder by default, since it lists the user's folders). `/bagcheck:review` judges and recommends.
   `bagcheck move` (`src/move/`) applies a move after the same plan, fingerprint and yes as take: it copies a
   skill, command, subagent or rule of `~/.claude` into each project's `.claude` (new files only; a piece with a
   link inside, or key-like text when it goes to a project, is refused), then sets the original aside in
   `~/.claude/bagcheck/aside/<id>/` (never deleted) and records it in `~/.claude/bagcheck/moved.json`.
   `move --undo` puts the originals back into free places and removes the copies still as written, with the same
   path checks as `take --undo`; it checks every path in the record against where a move of that piece would have
   put it (a forged record can name only those). Files named like secrets (dotfiles, keys, `credential`) never go
   into a project. Accepted gaps: a process killed mid-apply leaves the originals in the aside folder with no
   record, and a file created between the check and the rename can be replaced (Node has no no-replace rename).
   Plugins and MCP servers are not moved: the skill gives the commands. `bagcheck pack` (`src/pack/`) writes the
   proposal as a bundle for another machine: a new folder (private temp by default, never an existing one) with
   `pack.json` and a folder per group (`base`, `profile-<n>-<stacks>`) holding copies of its pieces, laid out as
   in `.claude`; files named like secrets (on any folder of the way, so `.git` too) or with key-like or
   password-like text are left out, project folders are kept by name only, and plugins (with their marketplace
   source, only a GitHub repo or plain https URL) and MCP server names are listed only. `bagcheck unpack` reads a
   bundle as untrusted and runs take's plan on each group (`own`: no license check), the base to `~/.claude` and
   a profile to its own project (never home) that `--profile` names; its pieces are labelled as from a bundle,
   not trusted. It prints the plugin commands for the user, each source next to its keys, with a trust warning. `review --html` writes the
   review as one leaflet page (`src/report/review-html.ts`), with the same rules as phase 3's page.

6. **Rules into hooks** (first version): `bagcheck rules` (`src/rules/`) reads the user's and projects'
   instructions and lists lines that forbid something one of the fixed checks in `src/rules/checks.ts` can see
   before a tool runs (Bash command, text written to a file, the file's path). `rules --draft` writes a new
   folder holding a plugin, `rule-guards`, with one `PreToolUse` hook; its script is built only from those checks,
   with the rule line as a quoted reason, so a rule file never puts code into a hook. It is added only through
   `take` (plan, yes, fingerprint, undo). `/bagcheck:rules` judges the matches and asks.
   The guard is a guard rail, not a boundary: patterns are bounded and text over 64 KB gets `ask`, so no input
   can time it out; `deny` wins over `ask`; a call it cannot parse goes through. Only the user's own rule lines
   are quoted as reasons (cleaned of control and bidi characters); a project's, which may be cloned, never are.
7. **Suggest** (first version): `bagcheck suggest` (`src/suggest/`) reads the marketplace copy Claude Code keeps
   (`~/.claude/plugins/marketplaces/claude-plugins-official`, or `--from`) and lists plugins the user does not have
   (installed or switched on) whose descriptions mention the stacks of their projects; plugins about other stacks
   only are left out, the rest are counted by category. The CLI stays offline: refreshing the copy is a command
   for the user. Names that could be read as options are skipped, local folders must stay inside the copy, and
   only plain https or GitHub sources are shown. A folder is offered to `fit` only as `fitCommand`, quoted, and
   only when its path has no quote or shell character. The install command uses the name Claude Code registered
   for the marketplace (from `known_marketplaces.json`), never one the manifest claims; `added: false` says the
   user must add it first. Plugins whose names say the stack (and `-lsp`) rank first. `/bagcheck:suggest` judges
   the word matches and runs `fit`.
8. **Start a project** (first version): `bagcheck start <dir>` (`src/start/`) proposes a starter kit for a new or
   empty project. Stacks come from its files or `--stack`. It lists the pieces in the `.claude` of the user's
   projects that share stacks (siblings), with their uses there (`review/by-project.ts` credits each session to
   the deepest project holding it), the user-scope pieces and plugins that already reach it (`have`), `suggest`'s
   plugins for its stacks, the commands its files show and a first CLAUDE.md draft (`claude-md.ts`: built only
   from fixed text and the cleaned folder name, never from read text). A project holding the folder is not a
   sibling: its `.claude` already applies. `start --piece kind:name... --claude-md|--claude-md-from <file>` plans
   the chosen pieces (only ones the proposal lists) and a new `.claude/CLAUDE.md` as one kit through take's
   `buildKitPlan` (several folders, one fingerprint, sorted so changing use counts do not change it) and applies
   it on `--apply`. The CLAUDE.md is a take kind of its own (`instructions`, `src/take/instructions.ts`): only in
   a project with no CLAUDE.md (root or `.claude`), at most 16 KB, refused with control, format or separator
   characters or key-like text, and printed whole in the plan. The record marks a kit's pieces with the time it
   was applied; `start --undo` removes the last kit (the mark must be an ISO time, at most 50 entries), and undo
   may remove `<project>/.claude/CLAUDE.md` only for an `instructions` entry. `/bagcheck:start` reads each piece
   before proposing it (a sibling may be a cloned repository), adds conventions from siblings' CLAUDE.md files to
   the draft with the user's yes, keeps the kit to about five pieces, and leaves plugin installs to the user.
   `start --html` (`src/report/start-html.ts`) shows the proposal as a leaflet page with the same rules as phase 3's
   (no script, a CSP, `esc()`): global, this folder (its pieces and the plugins `installed_plugins.json` lists for it
   with a `project` or `local` scope, `fit/plugins.ts` `readInstallScopes`) and proposed. Each suggested plugin carries
   a scope hint (`scopeFor`): `user` only when every project of the user, at least three with the new one, is about its
   stacks; the install command is printed with `--scope`.
   `hasHistory` is false when there are no sessions and no project of the same stacks: the report says so, a missing
   marketplace copy gets a plain message with the command that adds it, and the skill's "No history yet" path asks the
   user a few questions to write a first CLAUDE.md instead of judging pieces that do not exist.
   `bagcheck corrections` (`src/start/corrections.ts`) is the first command that reads the text of the user's own
   messages: only those typed right after the user stopped Claude or refused a tool (the reason typed with a
   refusal counts), or that open with a correction cue; never tool results, pasted blocks, messages over 4000
   characters, meta lines or subagent runs. Each quote is cleaned, has secret-like text, emails, query strings and
   the home folder removed (wider patterns than elsewhere, run before the shared ones), and is cut to 200
   characters; at most 40. The `/bagcheck:start` skill judges which are corrections about how Claude works and
   proposes a CLAUDE.md line (in its own words, never a copied quote) or a hook through `/bagcheck:rules`.

Found by running on real plugins (ECC, the official marketplace): hooks and scripts that read
`process.env.CLAUDE_PLUGIN_ROOT` without `$` are refused like `${CLAUDE_PLUGIN_ROOT}`; a hooks file's `modules`
(app code the desktop app runs) is listed by inspect and refused by take; take refuses files whose names differ
only in case or accents (one file on macOS); long hook commands are printed whole only once in the plan. Hook
events and keys bagcheck does not know (`UserPromptExpansion`, `asyncRewake`, `holdsTools`) are refused, not
guessed.

## Rules that must not break

1. **Read only.** Never install, start a server, run a hook or an install script. Writing to the user's config
   happens only in phase 4 (`take --apply`), through Claude, after showing the exact change and getting a yes.
   Besides new files, it may add entries to a project's `.mcp.json` and hooks to `settings.local.json` or
   `~/.claude/settings.json` (keeping a backup, never changing an existing entry); it never writes `~/.claude.json`.
   `take --undo --apply` removes what a take wrote, only where it is still as written, after the same plan and yes.
   `move --apply` copies pieces of `~/.claude` into projects and moves the originals aside, never deleting them;
   `move --undo --apply` puts them back. `unpack --apply` writes a bundle's pieces through take, the same way,
   and so does `start --apply`, which may also create a project's `.claude/CLAUDE.md` when it has none.
2. **Everything read is untrusted.** Manifests are validated with Zod (`src/inspect/manifest.ts`); a bad file
   becomes a warning, never a crash. All reads go through `src/inspect/fs-safe.ts`, which refuses paths and
   symlinks outside the inspected folder and files over 1 MB.
3. **Secrets are names only.** For MCP and LSP servers keep the program name, host and env variable names;
   never arguments, header values or env values.
4. **Estimates say so.** Tokens are about 3 characters per token; the listing budget uses Claude Code's 4
   characters per token at 1% of the window.
5. **Real names.** Skills, subagents, hooks, plugins: no metaphor layer.

## Conventions

- TypeScript strict, run directly by Node 24 (type stripping): only erasable syntax, imports with `.ts`.
  No `any`, no silenced errors, no debug `console.log`.
- Everything in the project is in English: code, comments, names, commits, CLI output, docs and pages such as
  the HTML view. Only the conversation with the owner is in Spanish.
- Tests with Vitest for logic and for every bug fixed; fixtures are built in temp folders (`test/helpers.ts`).
- Ask before committing, pushing or adding a dependency (say which and why).
