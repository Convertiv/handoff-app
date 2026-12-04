# Token Sources Module

Reads workspace token files (`tokens.sources` in the config) into the same `tokens.json` that a Figma `fetch` writes. The foundations pages, `publish tokens`, checkout and the registry token sets (`src/registry/tokens/sets.ts`) read that document, so they need no change.

## Files

| File | Purpose |
|------|---------|
| `dtcg.ts` | Pure. `collectTokens()` walks a DTCG document (inherited `$type`); `createAliasResolver()` resolves `{a.b.c}` aliases at any depth of a value; `convertDtcg()` turns `color`, `typography` and `shadow` tokens into `localStyles.color`, `typography` and `effect` |
| `merge.ts` | Pure. `mergeWorkspaceTokens()` merges converted tokens into a documentation object; `buildDesignMap()` rebuilds `localStyles.$map` |
| `index.ts` | File access: `readTokenSources()` globs and reads the files, `writeWorkspaceTokens()` merges and writes `tokens.json`, `syncWorkspaceTokens()` runs before `build`, `start` and `dev` |

## Rules

- **Names follow the Figma extractor.** A path splits like a style name `Group/Subgroup/Name`. A leading segment that repeats the type (`color.blue.600`) is removed when two or more segments remain. A brand is prepended, so it becomes the group and the token's first segment the subgroup.
- **Ids start with `dtcg:`.** A merge first removes every earlier `dtcg:` entry, then every entry whose `reference` a workspace token takes, then appends the workspace tokens. The merge is idempotent, a removed token leaves the document, and a workspace token wins over a Figma token with the same reference.
- **Alias lookup order:** the token's own source, then sources without a brand, then the other sources in config order.
- **`tokens.json` is rewritten only when its content changes.** The component build cache (`src/cache`) watches that file.
- Types without a foundation page (dimension, number, ...) are counted and logged, not written.

## Flow

```
fetch:           [Figma extract, when configured] → writeWorkspaceTokens → buildCustomFonts → buildStyles
build/start/dev: syncWorkspaceTokens → (when tokens.json changed) buildCustomFonts → buildStyles → app build
```

Tests: `test/token-sources.test.ts`, fixture in `test/fixtures/token-sources`.
