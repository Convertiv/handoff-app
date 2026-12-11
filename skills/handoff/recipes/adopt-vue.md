# Adopt an existing Vue 3 app

> **Status: not verified on 2.3.0-1.** On a fresh `create-vue` app (Vue 3.5,
> Vite 8), Vue items fail to build with
> `Failed to load transformWithEsbuild` or
> `At least one <template> or <script> is required in a single file component`.
> If the build shows either error, stop and tell the user. Do not change the
> app's Vite or Vue versions to work around it.

Same flow as [adopt-react.md](adopt-react.md): workspace, inventory, gate,
declarations, verify. Only the differences are listed here.

## Requirements

- Vue 3.3 or a later 3.x, and `@vitejs/plugin-vue` 6. A `create-vue` project
  has both. Otherwise: `npm install -D @vitejs/plugin-vue@^6`.
- Vue previews render in the browser only, so items have no HTML code view.

## Workspace

Follow Phase 0 of the React recipe with these changes:

- `handoff/tsconfig.json` extends the app's root config. A solution-style
  config with `references`, as `create-vue` writes, works:

  ```json
  { "extends": "../tsconfig.json", "include": ["../src", "handoff.config.ts"] }
  ```

  If `extends` points at a solution config with `"files": []`, extend
  `tsconfig.app.json` instead.

## Declaration

Import the `.vue` file by a relative path:

```ts
// src/components/AppButton/app-button.handoff.ts
import { defineCatalogItem, type Preview } from 'handoff-app/vue';
import AppButton from './AppButton.vue';

const item = defineCatalogItem({
  id: 'app-button',
  name: 'Button',
  description: 'Primary or secondary action. One primary button per view.',
  group: 'Actions',
  type: 'element',
  implementation: AppButton,
});

export default item;

type AppButtonPreview = Preview<typeof item>;

export const Primary = { args: { label: 'Save', variant: 'primary' } } satisfies AppButtonPreview;
```

- Handoff reads props with `vue-component-meta`. `defineProps<T>()`,
  `withDefaults`, runtime `props`, the Options API and `defineModel()` all give
  arguments. Emits do not.
- Put each prop's JSDoc comment on its own line above the prop.
- A preview cannot declare `render`. To show slots or context, write a small
  demo component beside the item and document it as the implementation only
  when the user agrees.
- `Preview<typeof item>` types args only when TypeScript knows the real type
  of the `.vue` import (Volar / `vue-tsc`). With a `*.vue` shim, args accept any
  value.
- Each component directory is one item. Vue apps often keep several `.vue`
  files in one folder. In that case list the item directory itself in
  `catalog.include` (for example `../src/components/AppButton`), not its parent.

## Verify

Same as the React recipe: `npm run handoff:build` exits 0, then
`npm run handoff:dev` and check `http://localhost:3000/system/`.
