# Product

<!-- impeccable:product-schema 1 -->

The owner asked Claude to answer the init interview from the project's context instead of being asked.
Facts below come from AGENTS.md, README.md, the owner's private vision document and the owner's statements in conversation;
those marked (inferred) are Claude's reading and await the owner's confirmation.

## Platform

web

## Users

Claude Code users who extend their agent with plugins, skills, subagents, hooks and MCP servers, often after
a recommendation ("install ECC, it is great"). Their situation: a plugin or marketplace is on their screen and
they are deciding whether to install it, all of it or part of it. The first user is the owner, a developer
working mostly in TypeScript / Next.js with some Python and Rust projects. (inferred) Other users are
developers comfortable in a terminal who read a report once, decide, and move on.

## Product Purpose

bagcheck shows what a Claude Code plugin brings before it is installed: its pieces, what they cost every turn,
what runs on its own on the user's machine, and how it fits the user's own setup, rules and projects. It exists
because Claude Code's own screens say little about a plugin (ECC's description is "Skills, agents & hooks" for
510 pieces), and because the owner's study showed that past the skill listing budget descriptions are dropped
and the agent uses those skills in 19% of runs instead of 100%. Success: the user decides with numbers about
their own setup instead of on trust, and installs only the pieces that help them. Once installed, the same
reading turns on the user's own setup: what belongs in every project, what only in one stack's projects, what
goes unused and what repeats.

## Positioning

Other tools manage, toggle or recommend pieces that are already installed or listed in their own catalog, or
audit a plugin for security only. bagcheck reads any plugin or marketplace before it is installed, and
measures it against the user's real setup: the skill listing budget with evidence from skill-dose-bench,
overlaps with what they have, pieces for stacks they do not use, and lines of their own rules the plugin
speaks about. See the memory note on similar projects (loadout tools, plugvet).

## Operating Context

- Run from a terminal (`bagcheck inspect | fit | view | take <folder>`, `bagcheck review | plan | move | pack |
  unpack | rules | suggest | start | corrections`) or from Claude Code through the `/bagcheck:check`, `/bagcheck:take`,
  `/bagcheck:review`, `/bagcheck:rules`, `/bagcheck:suggest` and `/bagcheck:start` skills, which run the CLI and have
  Claude judge the evidence.
- Inputs are folders on disk: a plugin, a marketplace Claude Code already downloaded
  (`~/.claude/plugins/marketplaces/`), or a cloned repository.
- The HTML view is one local file opened in a browser, read once to decide; it may be kept or shared.

## Capabilities and Constraints

- Read only: never installs, starts a server, runs a hook or an install script. The one write to the user's
  setup is `take --apply`: it copies the pieces a plan showed, only after the user's yes, creating files and
  never overwriting them; MCP servers are added to a project's `.mcp.json`, after a backup, never changing an
  existing entry; a plugin's hooks are added to `settings.local.json` (project) or `~/.claude/settings.json`
  (user) the same way, with their scripts copied. For every project it prints the `claude mcp` command instead
  of writing `~/.claude.json`. `take --undo --apply` removes what a take wrote, only where it is unchanged.
  `move --apply` copies pieces of `~/.claude` into projects and sets the originals aside (never deleted);
  `move --undo --apply` puts them back.
  `unpack --apply` recreates a bundle's pieces through take, and a hook drafted by `rules --draft` is added
  through take too. `view`, `plan` and `pack` write new files of their
  own.
- `review` counts calls in the sessions Claude Code keeps; it stores names and counts, never conversation text.
- Everything read is untrusted data; secrets are kept as names only.
- Token figures are estimates and must say so.
- Real names for pieces (skills, subagents, hooks, plugins): no metaphor layer.
- The HTML view works with no network and no script (Content-Security-Policy `default-src 'none'`).
- Moving or removing pieces from `~/.claude` is left to the user: bagcheck proposes the profile per stack and
  gives the commands, it does not run them.
- All product text is in English.

## Brand Commitments

- Name: bagcheck (the airport bag check before boarding). Tagline in use: "check the bag before it boards
  your agent".
- The owner's vision document (not in the repo) is a reference for ideas, not a binding visual system.
- The owner rejected the RPG framing of the predecessor (agent-rpg) as hard to read.

## Evidence on Hand

- Real measurements: ECC inspected (about 44,400 tokens per turn, 412 listing entries, 27 hooks), the official
  marketplace (55 local plugins), impeccable (about 411 tokens per turn).
- skill-dose-bench results (github.com/greyngs/skill-dose-bench).
- No testimonials, user counts or endorsements exist; none may be invented.

## Product Principles

1. Numbers about the user's own setup beat general advice.
2. Show what runs on its own as plainly as what costs tokens.
3. Never act unasked: report and recommend; the only change bagcheck makes is the copy the user approved, exactly
   as shown.
4. Say what is an estimate and what is evidence for Claude to judge.
5. Read once, decide fast: lead with the verdict, keep the detail one step away.
