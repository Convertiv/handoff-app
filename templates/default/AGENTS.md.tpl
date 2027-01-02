# AGENTS.md

This is a Handoff project: the design system of {{projectName}}, built with
`handoff-app` {{handoffVersion}}. Handoff documents components, design tokens and
pages, and serves them to people and to coding agents.

## Skill

Read the Handoff skill before you change this project:
`node_modules/handoff-app/skills/handoff/SKILL.md`. It has recipes for adding
components, connecting MCP and publishing to a registry. To copy it into
`.claude/skills/handoff/`, run `npx handoff-app eject:skill`.

## Commands

```bash
npm run start       # docs site with file watchers at http://localhost:3000
npm run build       # static build into out/
npm run fetch       # fetch tokens from Figma (needs the Figma values in .env)
npm run publish -- all --dry-run   # list what a publish uploads; no registry needed
npx handoff-app validate:components
```

## Layout

- `handoff.config.ts` (or `.js`): app settings, `catalog.include`, `runtime`.
- `components/<id>/`: one catalog item per directory. The component file and
  its `<id>.handoff.ts` declaration sit side by side.
- `pages/`: Markdown documentation pages.
- `exported/`: tokens fetched from Figma. Commit it.
- `.handoff/data/`: documents that screens store. Commit it, and
  `.handoff/.gitignore`. The rest of `.handoff/` is local. Never delete the
  directory; run `npx handoff-app clean` instead.
- `out/`, `public/api/`, `.vercel/`: generated. Do not edit or commit.

## Rules

- Declare items with `defineCatalogItem` from `handoff-app/react` (or `/vue`,
  `/angular`, `/handlebars`). Each named export of a declaration is a preview.
- Do not use the 1.x fields `title`, `previews`, `should_do`,
  `should_not_do` or `entries.template`. The build rejects them.
- Previews use invented data. No real names, emails or customer copy.
- A new item directory must be inside a path listed in `catalog.include`.
- After a change, run `npm run build`. It exits 1 and names each item that
  failed. Fix every failure before you hand off.
- `npm run start` serves an MCP endpoint at `http://localhost:3000/api/mcp/`.
  Keep the trailing slash.
- Secrets go in `.env` through `fromEnv()`, never in `handoff.config`.
