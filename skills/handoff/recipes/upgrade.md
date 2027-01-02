# Upgrade a Handoff project

Use this when a project already uses `handoff-app` and needs a newer version.
In the subdirectory layout, set `HANDOFF_WORKING_PATH=handoff` for each
`handoff-app` command, and read `.handoff/` below as `handoff/.handoff/`.

## Steps

1. Note the installed version and make sure that the project builds before you
   change anything:

   ```bash
   npx handoff-app --version
   npx handoff-app build
   ```

2. Install the new version. See "Package and version" in SKILL.md for the tag.
   The migration guides ship inside the package, so read them after this step.

3. From 1.x, follow `node_modules/handoff-app/UPGRADE.md` first.

4. Read `node_modules/handoff-app/CHANGELOG.md`. Apply the "Upgrade" section of
   each release after the old version, up to the new one, oldest first.

5. If the project has a registry, tell the user that it needs
   `npx handoff-app db:migrate` before the new version is deployed. Run it only
   with the user's approval, because it changes the registry database.

6. If the project uses screens and its `.gitignore` lists `.handoff/`, ask the
   user whether to commit the screen documents in `.handoff/data/`. New
   projects do. Without an answer, keep the rule: screens work the same, and
   the documents stay on that machine. To commit them, follow the steps in the
   2.3.0 "Upgrade" section, in that order.

## Verify

- `npx handoff-app build` exits 0.
- `git check-ignore .handoff/cli-auth.json` prints the path. If it prints
  nothing, Git can see the registry login. Do not commit until it does.
- `npx handoff-app start` serves `http://localhost:3000/system/`, and the
  previews render.
- Report the old and new versions, the sections you applied, and what is left
  for the user.
