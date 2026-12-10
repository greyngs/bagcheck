/** Fixed tables used to detect stacks and topics. Patterns are built from these literals, never from files read. */

export const STACKS = [
  'typescript', 'javascript', 'node', 'react', 'nextjs', 'vue', 'svelte', 'angular', 'prisma', 'tailwind', 'vitest',
  'jest', 'playwright', 'python', 'fastapi', 'django', 'flask', 'sqlmodel', 'pytest', 'rust', 'go', 'java', 'kotlin',
  'spring', 'csharp', 'ruby', 'rails', 'php', 'laravel', 'swift', 'dart', 'flutter', 'elixir', 'cpp',
] as const;
export type Stack = (typeof STACKS)[number];

/** A file in a project's root and the stacks it shows. */
export const FILE_MARKERS: ReadonlyArray<readonly [string, readonly Stack[]]> = [
  ['package.json', ['javascript', 'node']],
  ['tsconfig.json', ['typescript']],
  ['pyproject.toml', ['python']],
  ['requirements.txt', ['python']],
  ['setup.py', ['python']],
  ['Pipfile', ['python']],
  ['Cargo.toml', ['rust']],
  ['go.mod', ['go']],
  ['pom.xml', ['java']],
  ['build.gradle', ['java']],
  ['build.gradle.kts', ['kotlin']],
  ['Gemfile', ['ruby']],
  ['composer.json', ['php']],
  ['Package.swift', ['swift']],
  ['pubspec.yaml', ['dart']],
  ['mix.exs', ['elixir']],
  ['CMakeLists.txt', ['cpp']],
];

/** File extensions in a project's root that show a stack (`App.csproj`). */
export const ROOT_EXTENSIONS: ReadonlyArray<readonly [string, Stack]> = [
  ['.csproj', 'csharp'],
  ['.sln', 'csharp'],
];

/** npm dependency names and the stacks they show. A trailing `*` matches a scope prefix. */
export const NPM_MARKERS: ReadonlyArray<readonly [string, readonly Stack[]]> = [
  ['typescript', ['typescript']],
  ['next', ['nextjs', 'react']],
  ['react', ['react']],
  ['react-native', ['react']],
  ['vue', ['vue']],
  ['nuxt', ['vue']],
  ['svelte', ['svelte']],
  ['@sveltejs/kit', ['svelte']],
  ['@angular/core', ['angular']],
  ['prisma', ['prisma']],
  ['@prisma/client', ['prisma']],
  ['tailwindcss', ['tailwind']],
  ['@tailwindcss/*', ['tailwind']],
  ['vitest', ['vitest']],
  ['jest', ['jest']],
  ['@playwright/test', ['playwright']],
];

/** Dependency names looked for, line by line, in other marker files. */
export const LINE_MARKERS: ReadonlyArray<readonly [file: string, dependency: string, stack: Stack]> = [
  ['pyproject.toml', 'fastapi', 'fastapi'],
  ['pyproject.toml', 'django', 'django'],
  ['pyproject.toml', 'flask', 'flask'],
  ['pyproject.toml', 'sqlmodel', 'sqlmodel'],
  ['pyproject.toml', 'pytest', 'pytest'],
  ['requirements.txt', 'fastapi', 'fastapi'],
  ['requirements.txt', 'django', 'django'],
  ['requirements.txt', 'flask', 'flask'],
  ['requirements.txt', 'sqlmodel', 'sqlmodel'],
  ['requirements.txt', 'pytest', 'pytest'],
  ['Gemfile', 'rails', 'rails'],
  ['composer.json', 'laravel/framework', 'laravel'],
  ['pubspec.yaml', 'flutter', 'flutter'],
  ['build.gradle', 'org.springframework.boot', 'spring'],
  ['build.gradle.kts', 'org.springframework.boot', 'spring'],
  ['pom.xml', 'org.springframework.boot', 'spring'],
];

/** Words in a piece's name, description or path that show it is about a stack. */
export const STACK_KEYWORDS: ReadonlyMap<string, Stack> = new Map<string, Stack>([
  ['typescript', 'typescript'], ['tsx', 'typescript'], ['javascript', 'javascript'], ['nodejs', 'node'],
  ['react', 'react'], ['nextjs', 'nextjs'], ['next.js', 'nextjs'], ['vue', 'vue'], ['nuxt', 'vue'],
  ['svelte', 'svelte'], ['sveltekit', 'svelte'], ['angular', 'angular'], ['prisma', 'prisma'],
  ['tailwind', 'tailwind'], ['vitest', 'vitest'], ['jest', 'jest'], ['playwright', 'playwright'],
  ['python', 'python'], ['pytest', 'pytest'], ['fastapi', 'fastapi'], ['django', 'django'], ['flask', 'flask'],
  ['sqlmodel', 'sqlmodel'], ['pydantic', 'python'], ['rust', 'rust'], ['cargo', 'rust'], ['golang', 'go'],
  ['gofmt', 'go'], ['java', 'java'], ['kotlin', 'kotlin'], ['springboot', 'spring'], ['csharp', 'csharp'],
  ['dotnet', 'csharp'], ['.net', 'csharp'], ['rails', 'rails'], ['php', 'php'], ['laravel', 'laravel'],
  ['swiftui', 'swift'], ['dart', 'dart'], ['flutter', 'flutter'], ['elixir', 'elixir'], ['cpp', 'cpp'],
  ['c++', 'cpp'], ['cmake', 'cpp'], ['clangd', 'cpp'], ['gopls', 'go'], ['jdtls', 'java'], ['pyright', 'python'],
  ['ruff', 'python'], ['mypy', 'python'], ['clippy', 'rust'],
]);

/** Common English words that name a stack only in a piece's name or path, never in its description. */
export const NAME_ONLY_KEYWORDS: ReadonlyMap<string, Stack> = new Map<string, Stack>([
  ['go', 'go'], ['spring', 'spring'], ['swift', 'swift'], ['ruby', 'ruby'],
]);

/** Extensions in `paths:` patterns and file names. */
export const PATH_EXTENSIONS: ReadonlyMap<string, readonly Stack[]> = new Map<string, readonly Stack[]>([
  ['py', ['python']], ['rs', ['rust']], ['go', ['go']], ['ts', ['typescript']], ['tsx', ['typescript', 'react']],
  ['java', ['java']], ['kt', ['kotlin']], ['kts', ['kotlin']], ['cs', ['csharp']], ['rb', ['ruby']], ['php', ['php']],
  ['swift', ['swift']], ['dart', ['dart']], ['ex', ['elixir']], ['exs', ['elixir']], ['cpp', ['cpp']], ['hpp', ['cpp']],
  ['cc', ['cpp']], ['vue', ['vue']], ['svelte', ['svelte']],
]);

/** Languages and runtimes; every other stack is a framework or tool built on one of them. */
export const LANGUAGES: ReadonlySet<Stack> = new Set<Stack>([
  'typescript', 'javascript', 'node', 'python', 'rust', 'go', 'java', 'kotlin', 'csharp', 'ruby', 'php', 'swift',
  'dart', 'elixir', 'cpp',
]);

/** Stacks that imply others: a Next.js project is also a React and JavaScript one. */
export const IMPLIED: ReadonlyMap<Stack, readonly Stack[]> = new Map<Stack, readonly Stack[]>([
  ['typescript', ['javascript']],
  ['nextjs', ['react', 'javascript', 'node']],
  ['react', ['javascript']],
  ['fastapi', ['python']],
  ['django', ['python']],
  ['flask', ['python']],
  ['sqlmodel', ['python']],
  ['pytest', ['python']],
  ['rails', ['ruby']],
  ['laravel', ['php']],
  ['flutter', ['dart']],
  ['spring', ['java']],
  ['kotlin', ['java']],
]);

export interface Topic {
  id: string;
  label: string;
  /** Lowercase literals; a line mentions the topic when it contains one as a whole word or phrase. */
  phrases: readonly string[];
}

/** Topics a piece and a rule can both speak about. Phrases are English and Spanish: rules are often not English. */
export const TOPICS: readonly Topic[] = [
  { id: 'git-commit', label: 'Commits', phrases: ['git commit', 'commit', 'commits', 'conventional commits'] },
  { id: 'git-push', label: 'Pushing', phrases: ['git push', 'push', 'force-push', 'force push'] },
  {
    id: 'install-deps',
    label: 'Installing dependencies',
    phrases: ['npm install', 'pnpm add', 'yarn add', 'pip install', 'uv add', 'cargo add', 'install dependencies', 'dependencia', 'dependencias', 'instales dependencias'],
  },
  {
    id: 'reply-language',
    label: 'Language of replies',
    phrases: ['respond in', 'reply in', 'answer in', 'in english', 'in spanish', 'en español', 'en inglés', 'respóndeme', 'idioma'],
  },
  { id: 'tests', label: 'Tests and coverage', phrases: ['tdd', 'test first', 'test-first', 'coverage', 'cobertura'] },
  { id: 'debug-logs', label: 'Debug logging', phrases: ['console.log', 'print(', 'debug log', 'depuración'] },
  { id: 'any-type', label: '`any` and silenced errors', phrases: ['`any`', ': any', 'as any', 'any type', 'tipo any', '@ts-ignore', '@ts-expect-error', 'eslint-disable'] },
  { id: 'refactor-scope', label: 'Changes outside the task', phrases: ['refactor', 'refactoriza', 'out of scope', 'fuera del alcance'] },
  { id: 'emojis', label: 'Emojis', phrases: ['emoji', 'emojis'] },
];

/** Words too common to say two pieces are about the same thing. */
export const STOPWORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'your', 'you', 'use', 'used', 'using', 'when', 'what', 'from', 'into',
  'are', 'any', 'all', 'can', 'will', 'not', 'but', 'its', 'has', 'have', 'how', 'who', 'which', 'then', 'than',
  'about', 'after', 'before', 'each', 'every', 'more', 'most', 'other', 'such', 'only', 'also', 'like', 'just',
  'code', 'file', 'files', 'agent', 'agents', 'skill', 'skills', 'command', 'commands', 'claude', 'user', 'users',
  'should', 'must', 'make', 'help', 'helps', 'run', 'runs', 'task', 'tasks', 'work', 'new', 'one', 'two',
  'proactively', 'immediately', 'expert', 'specialist',
]);
