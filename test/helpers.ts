import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';

const created: string[] = [];

afterEach(async () => {
  await Promise.all(created.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Writes files (path → content) under root, creating folders as needed. */
export async function writeTree(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}

/** Writes files (path → content) into a new temporary folder and returns its path. */
export async function makeTree(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'bagcheck-test-'));
  created.push(root);
  await writeTree(root, files);
  return root;
}

export async function link(root: string, rel: string, target: string): Promise<void> {
  const at = path.join(root, rel);
  await mkdir(path.dirname(at), { recursive: true });
  await symlink(target, at);
}

export const skill = (name: string, description: string, body = 'Steps.'): string =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

export const json = (value: unknown): string => JSON.stringify(value, null, 2);
