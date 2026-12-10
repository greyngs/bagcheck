import { z } from 'zod';

/** The bundle's index, at its root. */
export const BUNDLE_FILE = 'pack.json';
/** A group folder: the base, or one profile. Plain names only, so a bundle cannot point outside itself. */
export const GROUP_FOLDER = /^(base|profile-[a-z0-9-]{1,80})$/;
/** Installed plugin keys and marketplace sources, as they may appear in a printed command. */
// Each part starts with a letter or digit: never read as an option, never `.` or `..`, never a local path.
export const PLUGIN_KEY = /^[A-Za-z0-9][\w.+-]*@[A-Za-z0-9][\w.+-]*$/;
export const GITHUB_REPO = /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/;
/** An https URL on a named public host: no login, no port, no query, no IP address, no localhost. */
export const GIT_URL = /^https:\/\/(?!localhost[./])[A-Za-z][\w-]*(?:\.[A-Za-z0-9][\w-]*)*\.[A-Za-z]{2,}(?:\/[A-Za-z0-9][\w.~-]*)+$/;

const Group = z.object({
  folder: z.string().regex(GROUP_FOLDER),
  stacks: z.array(z.string().max(50)).max(50),
  /** The folder names of this profile's projects on the machine it was packed on: a hint, never a target. */
  projects: z.array(z.string().max(300)).max(200),
});

const Plugin = z.object({
  key: z.string().regex(PLUGIN_KEY),
  /** `owner/repo` on GitHub or an https git URL; null when it was neither. */
  source: z.string().refine((s) => GITHUB_REPO.test(s) || GIT_URL.test(s)).nullable(),
  folder: z.string().regex(GROUP_FOLDER),
});

export const Bundle = z.object({
  version: z.literal(1),
  createdAt: z.string(),
  groups: z.array(Group).max(50),
  plugins: z.array(Plugin).max(500),
  /** MCP server names of the user scope; their settings may hold secrets, so they are not packed. */
  mcp: z.array(z.object({ name: z.string().max(200), folder: z.string().regex(GROUP_FOLDER) })).max(500),
  /** Pieces left out, and why. */
  skipped: z.array(z.object({ kind: z.string(), name: z.string(), reason: z.string() })).max(2000),
});
export type Bundle = z.infer<typeof Bundle>;
