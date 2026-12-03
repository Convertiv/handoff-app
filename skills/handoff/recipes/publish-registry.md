# Publish to a Handoff registry

A registry is a deployed, Postgres-backed Handoff app that serves one shared
catalog. A workspace builds content and publishes it there. Use this recipe
only when the user gives you a registry URL, or asks you to stand one up.

## Publish from a workspace

1. Check what a publish would upload. This needs no registry and no token:

   ```bash
   npm run publish -- all --dry-run
   ```

   (In the subdirectory layout: `HANDOFF_WORKING_PATH=handoff npx handoff-app publish all --dry-run`.)

2. Sign in. Either the device flow, which the user approves in the browser:

   ```bash
   npx handoff-app login --url https://registry.example.com
   ```

   or a token in `.env` (never committed):

   ```dotenv
   HANDOFF_REGISTRY_URL=https://registry.example.com
   HANDOFF_REGISTRY_ACCESS_TOKEN=hnd_...
   ```

   Publishing needs a token with read and write access.

3. Publish. `catalog` and `pages` need no Figma credentials; `tokens` and
   `assets` run the Figma fetch first:

   ```bash
   npm run publish -- catalog
   npm run publish -- pages
   npm run publish -- all            # everything, Figma values required
   npm run publish -- catalog hero   # only the named ids
   ```

4. Pull content others published: `npm run checkout -- all --dry-run`, then
   without `--dry-run`.

## Stand up a registry

Only when asked. Summary of the README "Registry" section:

1. Postgres database; set `DATABASE_URL`, `AUTH_SECRET` and the public `AUTH_URL`.
2. `npm run db:migrate` against that database.
3. `npm run build -- --target registry` (add `--package vercel` for Vercel), and deploy.
4. Open `/install` right away and create the first administrator. The first
   visitor can claim an uninstalled registry.

## CI

Publish on merge with `HANDOFF_REGISTRY_URL` and
`HANDOFF_REGISTRY_ACCESS_TOKEN` from the CI secrets. See "Publish from GitHub
Actions" in the package `RECIPES.md`.

## Verify

- The publish command exits 0 and lists each uploaded item.
- Open the registry URL and find the published items, or call
  `handoff_search_components` on `<registry url>/api/mcp/` with a read token.
