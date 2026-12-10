/**
 * What a hook can check before a tool runs, and the rule words that ask for it. Each check is fixed here: a hook
 * is made only from these, never from text in a rule, so a rule file cannot write code into a hook. They are a
 * guard rail against slips, not a security boundary: a command can always be written so that no pattern sees it.
 */
export interface Check {
  id: string;
  /** What it does, in plain words. */
  does: string;
  /** Words in a rule line that ask for it (matched on the lower-cased line). */
  asks: RegExp;
  /** What the hook reads: the Bash command, the text written to a file, or the file's path. */
  on: 'command' | 'content' | 'path';
  /**
   * The pattern the hook looks for. Every repetition is bounded and the hook reads at most a fixed amount of text,
   * so no command or file can make a check run long enough to time out (a timed-out hook lets the call through).
   */
  pattern: string;
  flags: string;
  /** For content checks: only files whose path matches this. */
  files?: string;
  /** `ask` lets the user approve each time; `deny` stops the tool call. */
  decision: 'ask' | 'deny';
}

/** `git`, then its own options (`-C dir`, `-c key=value`, `--no-pager`), then the subcommand. */
const git = (subcommand: string): string => `\\bgit(?:\\s+-[Cc]\\s+\\S{1,200}|\\s+--?[\\w-]{1,40}(?:=\\S{0,200})?){0,10}\\s+${subcommand}\\b`;
/** The rest of one shell command: up to a separator, bounded. */
const REST = '[^\\n;&|]{0,300}';
const CODE_FILES = '\\.(?:[cm]?[jt]sx?|vue|svelte|astro)$';
const TS_FILES = '\\.(?:[cm]?tsx?|vue|svelte|astro)$';

export const CHECKS: readonly Check[] = [
  {
    id: 'git-commit',
    does: 'asks you before any git commit',
    asks: /\bcommit|commitee/,
    on: 'command',
    pattern: git('commit'),
    flags: '',
    decision: 'ask',
  },
  {
    id: 'git-push',
    does: 'asks you before any git push',
    asks: /\bpush/,
    on: 'command',
    pattern: git('push'),
    flags: '',
    decision: 'ask',
  },
  {
    id: 'force-push',
    does: 'stops a forced git push (--force, -f, +branch; not --force-with-lease)',
    asks: /force[- ]?push|push --force|push -f\b/,
    on: 'command',
    pattern: `${git('push')}${REST}(?:\\s--force(?!-with-lease)\\b|\\s-[a-zA-Z]{0,10}f[a-zA-Z]{0,10}\\b|\\s\\+\\S)`,
    flags: '',
    decision: 'deny',
  },
  {
    id: 'reset-hard',
    does: 'asks you before git reset --hard',
    asks: /reset --hard/,
    on: 'command',
    pattern: `${git('reset')}${REST}\\s--hard\\b`,
    flags: '',
    decision: 'ask',
  },
  {
    id: 'rm-rf',
    does: 'asks you before a recursive, forced rm',
    asks: /\brm -(rf|fr)\b|\brm -r\b/,
    on: 'command',
    pattern: `\\brm\\b(?=${REST}(?:\\s-[a-zA-Z]{0,10}[rR]|\\s--recursive\\b))(?=${REST}(?:\\s-[a-zA-Z]{0,10}f|\\s--force\\b))`,
    flags: '',
    decision: 'ask',
  },
  {
    id: 'install-deps',
    does: 'asks you before adding a dependency (npm, pnpm, yarn, bun, pip, uv, poetry, cargo)',
    asks: /\binstal|dependenc/,
    on: 'command',
    pattern: '\\b(?:npm|pnpm|yarn|bun)(?:\\s+-\\S{1,40}){0,5}\\s+(?:i|install|add)(?:\\s+-\\S{1,40}){0,5}\\s+[^-\\s]|\\bpip3?\\s+install\\b|\\b(?:uv|poetry|cargo)\\s+add\\b',
    flags: '',
    decision: 'ask',
  },
  {
    id: 'pipe-to-shell',
    does: 'stops piping a download into a shell (curl … | sh)',
    asks: /\b(curl|wget)\b|\bpip(e|ing) (it |them )?(in)?to (a )?(shell|sh|bash)/,
    on: 'command',
    pattern: '\\b(?:curl|wget)\\b[^\\n;&]{0,500}\\|\\s*(?:sudo\\s+)?(?:ba|z|da)?sh\\b',
    flags: '',
    decision: 'deny',
  },
  {
    id: 'sudo',
    does: 'asks you before sudo',
    asks: /\bsudo\b/,
    on: 'command',
    pattern: '(?:^|[;&|(`]|\\$\\(|\\b(?:then|do|else|env|xargs|exec)\\b)\\s*sudo\\b',
    flags: 'm',
    decision: 'ask',
  },
  {
    id: 'console-log',
    does: 'asks you when JavaScript or TypeScript written to a file adds console.log',
    asks: /console\.log/,
    on: 'content',
    pattern: '\\bconsole\\.log\\(',
    flags: '',
    files: CODE_FILES,
    decision: 'ask',
  },
  {
    id: 'ts-any',
    does: 'asks you when TypeScript written to a file uses any',
    asks: /`any`|\b(?:typescript|ts|tipos?|types?)\b.{0,80}\bany\b(?!\s+(?:other|otr[oa]s?|more|longer))|\bany\b(?!\s+(?:other|otr[oa]s?|more|longer))\s*(?:[.:;,)]|$)|prohibid[oa]s?\s+any\b/,
    on: 'content',
    pattern: '(?::\\s*any\\b|\\bas\\s+any\\b|[<,|]\\s*any\\b)',
    flags: '',
    files: TS_FILES,
    decision: 'ask',
  },
  {
    id: 'silenced-errors',
    does: 'asks you when code written to a file adds @ts-ignore, @ts-nocheck or eslint-disable',
    asks: /ts-ignore|ts-nocheck|eslint-disable|silenci\w*\s+(?:los\s+|the\s+)?(?:errores|errors|lint|types?|tipos?)/,
    on: 'content',
    pattern: '@ts-ignore|@ts-nocheck|eslint-disable',
    flags: '',
    files: CODE_FILES,
    decision: 'ask',
  },
  {
    id: 'env-file',
    does: 'stops Edit and Write on a .env file (.env.example and the like are allowed; Bash is not checked)',
    asks: /\.env\b/,
    on: 'path',
    pattern: '(?:^|/)\\.env(?:rc)?(?:\\.(?!example$|sample$|template$|dist$)[\\w.-]{1,80})?$',
    flags: 'i',
    decision: 'deny',
  },
];

/**
 * A rule line forbids something, or asks to be asked first, rather than describing: English and Spanish. Bare
 * "no" stays (Spanish rules start with it), so a line can match while being about something else: Claude judges.
 * Word edges are Unicode-aware, so `sin` does not match inside `sinó`.
 */
export const FORBIDS = /(?<![\p{L}\d])(?:never|don'?t|do not|must not|mustn'?t|avoid|without|forbidden|prohibited|only (?:when|if|after)|ask (?:me |first|before)|confirm|no|nunca|sin|ni|evita\w*|prohibid[oa]s?|jam[aá]s|s[oó]lo|pregunta\w*|antes de)(?![\p{L}\d])/u;
