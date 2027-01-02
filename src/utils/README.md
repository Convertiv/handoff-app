# Utils Module

Shared utility functions used across the codebase.

## Files

| File | Purpose |
|------|---------|
| `logger.ts` | `Logger` class — console output. `success`, `warn`, and `error` add their own symbol, so messages do not include one. Lines show the time in watch mode (`showTime()`), and the full time and scope in debug output. `progress()` shows a spinner, or prints one line when the output is not a terminal. `grouped()` prints the lines of one parallel task together |
| `duration.ts` | `formatCount()`, `formatNames()`, `formatDurationMs()` — text for CLI messages |
| `version.ts` | `getPackageVersion()` — the installed `handoff-app` version |
| `pool.ts` | `runPool()` — runs a task for every item with a concurrency limit |
| `node-env.ts` | `withPreservedNodeEnv()` — restores `NODE_ENV` after Vite builds, even when they overlap |
| `filter.ts` | `evaluateFilter()`, `filterAndSort()` — generic object filtering with logical operators |
| `path.ts` | `generateFilesystemSafeId()` — creates short, safe directory names (base name + path hash) from paths |
| `handoff-directory.ts` | `ensureHandoffDirectory()`, `cleanHandoffDirectory()`, `findDataIgnoreRule()` — the `.handoff` directory of a workspace and its ignore rules. Call `ensureHandoffDirectory()` before every write below `.handoff` |
| `fs.ts` | `findFilesByExtension()` — recursive file search by extension |
| `markdown.ts` | `parseMarkdown()` — frontmatter parse without gray-matter's unbounded module cache |
| `index.ts` | `filterOutNull()` type guard |
