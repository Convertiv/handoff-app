# Adopt an existing React app

Catalog the components of a React app (Vite, Next.js, Create React App)
without changing them. Handoff lives in a `handoff/` subdirectory and uses the
app's own dependency tree.

## Phase 0: workspace (once)

1. Check the app's TypeScript: `npx tsc --version`. `handoff-app` 2.3 needs
   TypeScript 5.6 to 6.x; it reads prop types through the TypeScript API,
   which TypeScript 7 does not have. New `create-vite` apps ship TypeScript 7.
   If the app is on 7, stop and ask the user before you pin it:
   `npm install -D typescript@~5.9`. Then from the app root:

   ```bash
   npm install handoff-app@next
   ```

   An `ERESOLVE ... peer typescript@">=5.6 <7"` error means this step was skipped.

2. Add scripts to the app's `package.json` (prefix with `cross-env` on Windows):

   ```json
   "handoff:dev": "HANDOFF_WORKING_PATH=handoff handoff-app start",
   "handoff:build": "HANDOFF_WORKING_PATH=handoff handoff-app build"
   ```

3. Write `handoff/handoff.config.ts`:

   ```ts
   import { defineConfig } from 'handoff-app';

   export default defineConfig({
     app: { title: 'Example Components', client: 'Example' },
     catalog: { include: ['../src/components'] },
     entries: { scss: './main.scss' },
   });
   ```

   Paths are relative to `handoff/`. List every source folder that holds
   documented components. Each subfolder of a listed folder is one item.

4. Write `handoff/main.scss` to load the app's shared base styles (tokens,
   reset, fonts), not per-component styles:

   ```scss
   @import '../src/styles/base';
   ```

   Import a plain `.css` file **without** its extension, so Sass inlines it.
   Do not point `entries.scss` at a `.css` file (see Traps in SKILL.md). If the
   app has no shared stylesheet, leave `entries` out.

5. Write `handoff/tsconfig.json` so Handoff can make the property tables:

   ```json
   { "extends": "../tsconfig.app.json", "include": ["../src", "handoff.config.ts"] }
   ```

   Extend the config that holds the app's `compilerOptions`:
   `tsconfig.app.json` in a Vite app, `tsconfig.json` otherwise.

6. Add `handoff/public/api`, `handoff/out`, `handoff/.handoff` and
   `handoff/.vercel` to `.gitignore`.

## Phase 1: inventory (changes nothing)

Write `handoff/inventory.csv` and touch no other file. One row per candidate:

`id, file, type, group, tags, props, used_in, recommendation, reason`

- `type`: **block** is placed on a page as a full-width band (hero, table
  section, footer). **element** is used only inside a block (badge, card,
  button). Decide by where it is used, found by grepping imports, not by size.
- `group`: five to eight groups named for what the product's users care about,
  not for code structure (hooks, utils, common).
- `recommendation`: `document` or `skip`. Skip routes, layouts, providers,
  hooks, one-off wrappers, and anything with no props and no visual output.
- Flag near-duplicates in `reason`. Do not silently pick one.

## Gate

Stop. Show counts by type and group, the duplicates, and the five least
certain rows. Continue only when the user approves the CSV.

## Phase 2: declarations

For each `document` row, add `<id>.handoff.ts` beside the component. Use
`.handoff.tsx` only when a preview needs JSX.

- `implementation` is the imported component. Handoff reads its props from the
  TypeScript type (JSDoc on a prop becomes its description) and builds the CSS
  from every stylesheet the import chain loads.
- Args are serialized. A preview that needs an icon, a callback, JSX children,
  state or an app context (router, theme, data hook) uses `render` in a
  `.handoff.tsx` file, with a stub provider and invented data:

  ```tsx
  export const InRouter = {
    render: function InRouter(args) {
      return <MemoryRouter><Hero {...args} /></MemoryRouter>;
    },
  } satisfies HeroPreview;
  ```

- **Single-stylesheet components (until #275 ships).** If the component's
  import chain loads exactly one plain `.css` file, add `<id>.handoff.scss`
  beside it containing `@import './<file-without-.css>';` and add
  `entries: { scss: './<id>.handoff.scss' }` to the declaration.

## Verify

After each batch of ten, from the app root:

```bash
npm run handoff:build
```

- Exit code 0. On failure the log ends with
  `N component(s) failed to build: <ids>`. Add `-- --force` to rebuild items
  the cache skipped.
- Finish with `npm run handoff:dev`, open `http://localhost:3000/system/`, and
  confirm each component shows in its group with a styled, rendering preview.
  No styling usually means a missing import in `main.scss` or the
  single-stylesheet case.
