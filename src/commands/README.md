# Commands Module

Yargs command definitions for the handoff-app CLI. Each subdirectory maps to a CLI command.

## Structure

```
commands/
├── build/        # build:app, build:components
├── clean/        # clean (removes caches and the staged app)
├── dev/          # dev (bare Next.js dev server)
├── eject/        # eject:config, eject:pages, eject:skill, eject:theme
├── fetch/        # fetch (Figma data pipeline)
├── init/         # init (project initialization)
├── make/         # make:page, make:component
├── scaffold/     # scaffold (interactive component scaffolding)
├── start/        # start (dev server with watchers)
├── upgrade/      # upgrade:catalog (converts prerelease declarations; logic in src/upgrade)
├── validate/     # validate:components
├── index.ts      # Aggregates all commands
├── types.ts      # SharedArgs interface
└── utils.ts      # getSharedOptions() for common CLI flags
```

Each command file exports a `CommandModule` that Yargs registers at startup.
