---
name: handoff
description: Set up and work with Handoff (npm package `handoff-app` 2.3), the design system runtime. Covers creating a new Handoff project, cataloging the components of an existing React, Vue or Angular app, connecting a coding agent to the Handoff MCP endpoint, and publishing to a Handoff registry. Use when someone says "add Handoff to this repo", "document my components in Handoff", "set up a design system with Handoff", "connect Handoff MCP", or "publish to our Handoff registry".
---

# Handoff

Handoff turns a project's components, design tokens and Markdown pages into a
documentation site, and serves the same catalog to coding agents over MCP. A
deployed **registry** shares one catalog with many teams.

This skill ships inside the `handoff-app` package at
`node_modules/handoff-app/skills/handoff/`. It is also served at
https://www.handoff.com/skills/handoff/SKILL.md.

## Package and version

- Package: `handoff-app` on npm. Node.js 22 or later, npm 10 or later.
- This skill is for the 2.3 line. Until `2.3.0` is the `latest` tag, install
  the `next` tag: `npm install handoff-app@next`. After that, `^2.3.0`.
- Check the installed version with `npx handoff-app --version`. If it is
  below 2.3, upgrade before you follow a recipe. The 1.x declaration format
  (`title`, `previews`, `should_do`, `entries.template`) is not used here.

## Pick a recipe

| Situation | Recipe |
| --- | --- |
| No app yet; start a design system project | [recipes/new-project.md](recipes/new-project.md) |
| Existing React app (Vite, Next.js, CRA) | [recipes/adopt-react.md](recipes/adopt-react.md) |
| Existing Vue 3 app (see its status note) | [recipes/adopt-vue.md](recipes/adopt-vue.md) |
| Existing Angular 19+ app | [recipes/adopt-angular.md](recipes/adopt-angular.md) |
| Let a coding agent read the catalog | [recipes/connect-mcp.md](recipes/connect-mcp.md) |
| Share the catalog through a registry | [recipes/publish-registry.md](recipes/publish-registry.md) |

Read only the recipe you need. Each one ends with its own verify steps.

## Rules for every recipe

- Never edit, move or copy the app's own component files. Handoff adds files
  beside them: one `<id>.handoff.ts` declaration per component.
- One dependency tree. `handoff-app` goes in the package that holds the
  declarations. Never a second install with its own `node_modules`.
- Previews use invented data. No real names, emails, phone numbers or
  customer copy.
- Sort before you write. Propose the inventory (ids, block or element, groups),
  get it approved, then write declarations in batches of ten.
- Build after each batch. A build that exits 1 names each failed item. Fix
  every failure before you continue or hand off.
- Secrets go in `.env` and reach the config through `fromEnv()`.
- Do not run `login`, `publish` or `checkout` unless the user gave you a
  registry URL. A local workspace has no registry.

## Declaration shape (all renderers)

```ts
import { defineCatalogItem, type Preview } from 'handoff-app/react'; // or /vue, /angular
import Hero from './Hero';

const item = defineCatalogItem({
  id: 'hero',                 // kebab-case, unique across the catalog
  name: 'Hero',
  description: 'Opening band of a page: one heading, one supporting line.',
  group: 'Page sections',
  type: 'block',              // 'block' = a full-width band on a page; 'element' = used inside a block
  tags: ['header', 'intro'],
  shouldDo: ['One heading of at most eight words.'],
  shouldNotDo: ['Do not stack two heroes on one page.'],
  implementation: Hero,       // the imported component; Handoff finds the file and reads its props
});

export default item;

type HeroPreview = Preview<typeof item>;

export const Default = { args: { title: 'Spring league opens soon' } } satisfies HeroPreview;
```

- Each named export is a preview. `name` on a preview sets a display title.
- `description`, `shouldDo` and `shouldNotDo` are concrete advice from reading
  the component and its usages, not a restatement of the name.

## Traps

- **TypeScript 7 is not supported** in 2.3. `npm install` fails with
  `ERESOLVE ... peer typescript@">=5.6 <7"`, and a forced install crashes in
  `react-docgen-typescript`. Pin the app to `typescript@~5.9` with the user's
  approval.
- **A single plain `.css` stylesheet fails the build** in 2.3.0-1 with
  `"rollupOptions.input" should not include CSS files`. It hits `entries.scss`
  pointing at a `.css` file, and a component whose imports load exactly one
  `.css` file. Work around it with a `.scss` wrapper (see the React recipe).
  The fix is Convertiv/handoff-app#275; drop the wrappers once a release with
  it ships.
- Keep the trailing slash on the MCP URL: `/api/mcp/`. `/api/mcp` answers 308.
- Without a `tsconfig.json` in the working directory, every property table is
  empty and the log says `TypeScript config not found`.
- With pnpm, the package that holds the declarations must depend on
  `handoff-app` directly, or the build fails with
  `Could not resolve "handoff-app/react"`.
- A Next.js app cannot use the project-root layout (its `public/` is fixed).
  Use the `handoff/` subdirectory layout.
- If port 3000 is taken, set `HANDOFF_APP_PORT` and `HANDOFF_WEBSOCKET_PORT`.
- Without `npx playwright install chromium`, the catalog shows placeholder
  thumbnails. Previews still render.

## Report when you finish

Say what you documented, what you skipped and why, which items needed a
`render` wrapper or a `.scss` wrapper, and the exact build and verify output.
