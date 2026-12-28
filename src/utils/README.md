# Utils Module

Shared utility functions used across the codebase.

## Files

| File | Purpose |
|------|---------|
| `logger.ts` | `Logger` class — timestamped, color-coded console logging. `Logger.grouped()` prints the lines of one parallel task as a block |
| `pool.ts` | `runPool()` — runs a task for every item with a concurrency limit |
| `node-env.ts` | `withPreservedNodeEnv()` — restores `NODE_ENV` after Vite builds, even when they overlap |
| `filter.ts` | `evaluateFilter()`, `filterAndSort()` — generic object filtering with logical operators |
| `path.ts` | `generateFilesystemSafeId()` — creates short, safe directory names (base name + path hash) from paths |
| `fs.ts` | `findFilesByExtension()` — recursive file search by extension |
| `markdown.ts` | `parseMarkdown()` — frontmatter parse without gray-matter's unbounded module cache |
| `index.ts` | `filterOutNull()` type guard |
