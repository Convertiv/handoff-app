# New Handoff project

Use this when there is no app yet and the user wants a design system project
of its own. The project root is the Handoff working directory.

## Steps

1. Create the project without prompts:

   ```bash
   npx handoff-app@next init --yes --name my-design-system
   cd my-design-system
   ```

   `--yes` takes the defaults: a sample React button, TypeScript, and a
   `vercel.json` for a registry build. Change them with `--blank`,
   `--language javascript` or `--vercel static|none`. Without `--yes`, `init`
   asks each question. `init` installs the same `handoff-app` version that ran
   it and writes an `AGENTS.md` for the next agent.

2. Add a component. Each catalog item is one directory with the component and
   its declaration side by side:

   ```text
   components/card/Card.tsx
   components/card/card.handoff.ts
   ```

   Add the directory to `catalog.include` in `handoff.config.ts`, or list a
   parent directory (such as `components`) so each subdirectory is an item.
   The SKILL.md "Declaration shape" section gives the declaration format.

3. Optional: fetch tokens from Figma. Set `HANDOFF_FIGMA_PROJECT_ID` and
   `HANDOFF_DEV_ACCESS_TOKEN` in `.env`, then run `npm run fetch`. Commit
   `exported/`.

## Verify

```bash
npm run build
```

- Exit code 0, and the log has no `Failed` line.
- Run `npm run start` and open `http://localhost:3000/system/`. Each item shows
  in its group with a rendering preview.
- `curl -s -X POST http://localhost:3000/api/mcp/ -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`
  lists the `handoff_*` tools.
