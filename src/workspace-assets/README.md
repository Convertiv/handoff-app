# Workspace Assets Module

Adds the icons and logos configured under `assets` (see `WorkspaceAssetsConfig` in `src/types/config.ts`) to the Figma export. It writes the outputs that `fetch` writes, so the icon and logo pages, the filesystem asset store, and `publish assets` read them with no change.

## Files

| File | Purpose |
|------|---------|
| `index.ts` | `applyWorkspaceAssets()` — reads the sources, resolves each SVG body, merges into `tokens.json`, and writes `public/api/assets/{icons,logos}`, the icon sprite, `icons.zip` / `logos.zip`, and `logo-guidelines.json` |
| `manifest.ts` | Pure functions: read a folder and a manifest into entries, build asset objects, merge a collection |
| `iconify.ts` | `resolveIconifySvg()` — an installed `@iconify-json/<prefix>` or `@iconify/json` package, then the `.handoff/.cache/iconify` cache, then the Iconify API |

## Flow

```
fetch:            figmaExtract → applyWorkspaceAssets → fonts → styles
build/start/dev:  applyWorkspaceAssets → components → app
```

## Rules

- A workspace asset carries `source: 'workspace'`. Each run first drops these entries, so a deleted file disappears, then adds the current ones.
- On an id clash the workspace asset replaces the Figma asset in its position. A collection with no workspace source keeps its Figma assets.
- With no `tokens.json`, the step writes one with empty `localStyles` and `components`.
- `tokens.json` and the ZIP files are written only when the assets change.
- `logo-guidelines.json` (next to `tokens.json`) holds the logo set's usage rules. Only the workspace and static logo page read it; `publish assets` does not send it.

## Tests

`npm run test:unit` (`node:test` with `tsx`). The fixture in `test/fixtures/workspace-assets` uses invented icons and logos.
