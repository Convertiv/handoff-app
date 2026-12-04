# Upgrade Module

Automated steps from [UPGRADE.md](../../UPGRADE.md). The `upgrade:catalog` command
(`commands/upgrade/catalog.ts`) runs them.

## Files

| File         | Purpose                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `catalog.ts` | `convertDeclaration()`: one prerelease declaration source to a catalog item. `exportNameFor()`: a preview key as an export name |
| `index.ts`   | `findDeclarationFiles()`, `loadTypeScript()`, and `upgradeCatalog()`, which converts the files under some paths                 |

## How the conversion works

`convertDeclaration` parses the source with the workspace's TypeScript compiler, a peer dependency,
and edits the text in place. Comments, quotes, and formatting outside the changed fields stay as
written. It returns one of three results:

- `current`: the file has no prerelease helper.
- `converted`: the new source, the notes to check by hand, and the preview keys that changed name.
- `manual`: the reasons the file cannot be converted exactly. The file is not changed.

It never guesses. Previews built at run time (a spread, a `map`), a `defineComponent` without a
renderer, a CSF item with inline previews, a preview export that shadows a declared name, and a
field written both in the old and new spelling all come back as `manual`.

`upgradeCatalog` converts every file first, then converts the compositions again with the preview
renames, keyed by item id. An item without a literal `id` uses its directory name, as the loader does.

Tests are in `test/upgrade-catalog.test.js` (`npm run test:unit`).
