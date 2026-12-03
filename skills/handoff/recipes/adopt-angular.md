# Adopt an existing Angular app

> Status: taken from the package RECIPES.md; not yet run end to end for this
> skill. Report any step that fails.

Same flow as [adopt-react.md](adopt-react.md): workspace, inventory, gate,
declarations, verify. Only the differences are listed here.

## Requirements

- Angular 19 or later (`@angular/core`, `@angular/platform-browser`), with
  `@angular/compiler-cli` and `@angular/build`. An Angular CLI project has them.
- The Vite plugin that compiles the components:

  ```bash
  npm install -D @analogjs/vite-plugin-angular@^2.9
  ```

- Only standalone components can be items. Angular previews render in the
  browser only, so items have no HTML code view.

## Workspace

Follow Phase 0 of the React recipe. `handoff/tsconfig.json` extends the app's
`tsconfig.json`, so its `paths` and compiler options apply:

```json
{ "extends": "../tsconfig.json", "include": ["../src", "handoff.config.ts"] }
```

Point `entries.scss` at a wrapper that imports the app's global `styles.scss`.

## Declaration

```ts
// src/app/button/button.handoff.ts
import { defineCatalogItem, type Preview } from 'handoff-app/angular';
import { ButtonComponent } from './button.component';

const item = defineCatalogItem({
  id: 'button',
  name: 'Button',
  description: 'Primary or secondary action. One primary button per view.',
  group: 'Actions',
  type: 'element',
  implementation: ButtonComponent,
});

export default item;

type ButtonPreview = Preview<typeof item>;

export const Primary = { args: { label: 'Save', variant: 'primary' } } satisfies ButtonPreview;
```

- Signal inputs, `model()` inputs and `@Input()` properties are all arguments.
  Args are keyed by class property name; an input's `alias` also works.
- Inputs that args leave out keep their defaults. A missing required input is
  a render error.
- Handoff does not run the component file when it reads the declaration. Keep
  preview data in the declaration or another file, not in the component file.
- A preview cannot declare `render`. Wrap the component in a demo component to
  show content projection.
- Keep `templateUrl` and `styleUrl` files inside the item directory. `publish`
  uploads only files in that directory.

## Verify

Same as the React recipe: `npm run handoff:build` exits 0, then
`npm run handoff:dev` and check `http://localhost:3000/system/`.
