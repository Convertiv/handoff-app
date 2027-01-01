# Transformers Module

Transforms Figma design data into component previews, documentation, and build artifacts.

## Structure

```
transformers/
├── preview/
│   ├── component/      # Component builder, CSS/JS bundling, SSR rendering, validation
│   ├── component.ts    # Component transformer entry point, shared styles processing
│   └── types.ts        # Preview/component type definitions
├── plugins/            # Build plugins (React SSR render, Angular render, Vue render, Handlebars previews, CSF render with per-preview/story usage generation); each also emits the custom preview render shell
├── docgen/             # React component documentation generation
├── utils/              # Build utilities (handlebars, schema, HTML, SVG sprites, Vite logger, usage snippet helpers, render-shell.ts for the preview document, the custom preview shell and its postMessage protocol, frame-layout.ts for element frame layout and background, angular.ts for the Angular toolchain and input extraction, vue.ts for the Vue toolchain and prop extraction, tsconfig-paths.ts for workspace `paths` imports, type-nodes.ts for the TypeScript-to-docgen type tree, stylesheets.ts for the files a stylesheet loads)
├── plugins.ts          # Barrel re-exports for plugins
├── vite-config.ts      # Shared Vite configuration
└── types.ts            # Transformer-level type definitions
```

## Parallel builds

`processComponents()` (`preview/component/builder.ts`) builds up to `build.concurrency` components at the same time (four by default).

- React (CSF included) and Handlebars components build in the pool. Angular and Vue components build one at a time after it, because the workspace's compiler plugins are not known to be safe when builds overlap. `BUILDS_IN_PARALLEL` holds this choice for each renderer.
- The pool is inside `processComponents()`. Do not run several `processComponents()` calls at the same time: each one rewrites `components.json` and the sources record.
- `buildComponent()` returns its results. The code after the pool reads them in catalog order, so the summaries, the failure list and `shared.css` do not depend on which build ends first.
- A run prints one summary line. With `listBuilt`, which `build` and the startup of `start` set, it also prints one line per component or pattern. A failed step calls `recordBuildError()` (`utils/build-errors.ts`). At the end, the run logs each error once with the components it affects. A preview plugin throws an error, or records it if its other previews can still build. `Logger.grouped()` keeps the warnings and debug output of one component together.
- Spread `viteBaseConfig` into each Vite build. Its `logLevel` stops the progress that Vite writes straight to the terminal.
- Run each Vite build through `withPreservedNodeEnv()` (`utils/node-env.ts`).

## Preview frame layout

Each plugin passes its preview documents and render shell through `frameDocumentFor()` (`utils/frame-layout.ts`). A component of type `element` (the default) gets a style that centers its specimen in the frame, with 32px padding and a 100px minimum body height. Other types, such as `block`, keep the bare `<body>`, because a full-width block would shrink under the centering grid.

## Client-rendered previews

A renderer whose client artifact, `component/<id>.client.js`, renders its previews in the browser
shares one contract:

- **Browser**: the client source includes `CLIENT_RENDER_RUNTIME_SOURCE` (`utils/render-shell.ts`) and
  calls `mountPreviews(componentId, mount)`. `mount(container, { hydrate })` returns a `render(args)`
  function. The runtime finds every mount point (the custom preview shell, the standalone `#root` with
  its `#__APP_PROPS__` script, and each pattern mount marked `[data-handoff-component]`), parses the
  props, and reports render errors to the docs app. It also registers the mount in
  `window.__handoffMounts` (`registerClientMount`), so the component canvas can mount the component
  into containers it creates later. A container marked `data-handoff-render="client"` renders in the
  browser with no server markup. Handlebars and CSF artifacts, which render only the shell, register
  their mount the same way. A client artifact that adds nodes to the document head marks them with
  `data-handoff-owner="<componentId>"` and adds them again when they are gone, so the canvas can
  remove them with the component's last instance.
- **Build**: `emitClientPreviews()` (`plugins/client-previews.ts`) emits each preview document, its
  `-inspect` twin, and the render shell, and fills the component record.

React (`plugins/ssr-render.ts`) bundles its client with esbuild and passes server markup, which its
mount hydrates. A renderer that renders only in the browser uses `clientRenderPlugin()` instead. It
supplies a `ClientRenderer` (the client source, the properties, a usage function, and its watch
files) and adds its own Vite plugins. The preview build then bundles the client source as its entry. The client source resolves
its imports from the component file, so both use one copy of the framework. Stylesheets that the build
extracts, such as Vue `<style>` blocks or a stylesheet that a component imports, go into the client
artifact, which injects them when it loads:
no document references an extracted file.

A client-only renderer passes no markup, so `hydrate` means only that the container is not the custom
preview shell. A renderer that adds a server render later passes `markup` to `emitClientPreviews()` and
hydrates when `hydrate` is true, as React does in `plugins/ssr-render.ts`.

## Framework tooling

Handoff ships nothing that belongs to one framework. A renderer loads its framework and its Vite
plugin from the workspace, lazily, only when one of its components builds. `utils/workspace-packages.ts`
holds the shared parts:

- `requireWorkspacePackages()` checks that each package exists in a supported version. One error lists
  every missing or unsupported package, with the `npm install` command that fixes them.
- `useHandoffVite()` makes a workspace Vite plugin import Handoff's Vite. The plugin is a peer of
  Vite, so it would otherwise resolve the workspace's Vite, which can be a different copy. A Node
  resolve hook redirects the plugin's `vite` imports.

`package.json` declares each plugin as an optional peer dependency, so npm never installs it into a
project that does not use the renderer, and warns about an unsupported version.

## Angular previews

`plugins/angular-render.ts` builds an Angular item with `clientRenderPlugin()`. The workspace supplies
Angular 19 or later, `@angular/build`, and `@analogjs/vite-plugin-angular`, which drives the
`@angular/build` compiler. `requireWorkspacePackages()` (`utils/workspace-packages.ts`) checks them and
their versions, and `useHandoffVite()` makes the plugin import the Vite that runs the build.

1. `utils/angular.ts` writes `.handoff/.cache/angular/<id>.tsconfig.json`. It extends the workspace
   config, lists only the component, and turns emit on, because an editor-only config often sets `noEmit`.
   `tsconfigPathsPlugin()` (`utils/tsconfig-paths.ts`) resolves the workspace `paths` imports, which Vite does not read.
2. `readAngularComponent()` reads the selector and the inputs from the compiler's resolved directive
   metadata, so aliases, required inputs, `model()` and inherited inputs follow Angular's rules. The
   TypeScript checker resolves each input type into the docgen `deepType` tree. Parsed library
   declarations are shared by every program of the workspace.
   - Properties are keyed by class property name. Each property's `name` is the public input name,
     which the usage snippet binds.
   - Preview args can use either name. When both are given, the class property name wins, in the
     client mount and in the usage snippet.
   - The program also lists the `templateUrl` and `styleUrl` files, which the plugin adds as watch
     files, so the build cache, `start`, and `publish` track them. `clientRenderPlugin()` adds the
     files that each stylesheet loads, such as Sass partials, from Vite's `preprocessCSS()` with the
     build's config (`utils/stylesheets.ts`). A change to a shared partial rebuilds every component
     that uses it.
3. The Vite build type-checks and compiles the component ahead of time, so a template error fails the
   build with its location. The client artifact uses zone.js change detection when the workspace has
   `zone.js`, and zoneless change detection otherwise. A render with the same inputs updates the
   component in place; a render that drops an input creates a new component. There is no server
   render, so the preview documents carry no markup and the component has no HTML view.

## Vue previews

`plugins/vue-render.ts` builds a Vue item with `clientRenderPlugin()`. The workspace supplies Vue 3.3 or
later and `@vitejs/plugin-vue` 6, which is bound to the workspace `vue/compiler-sfc`. Handoff supplies
`vue-component-meta`, unless the workspace has its own.

1. `loadVueToolchain()` (`utils/vue.ts`) loads the tooling once per workspace, only when a Vue component
   builds. A failure is not cached. `requireWorkspacePackages()` checks Vue and the plugin, and
   `useHandoffVite()` makes the plugin use the Vite that runs the build.
2. `findVueTsconfig()` picks the workspace TypeScript config. A solution-style `tsconfig.json` defers to
   the referenced config whose files include the component. `tsconfigPathsPlugin()` resolves its `paths`
   in script imports, including `.vue` targets.
3. `readVueComponent()` reads the props of the default export with `vue-component-meta`: type-based and
   runtime props, `withDefaults`, the Options API, and `defineModel()`. One checker per config holds a
   language service; files that changed since the last read are read again, so `start` sees edits.
   - Defaults are read from the source text as constants, including factory defaults such as
     `() => ['a']`. Other defaults are left out.
   - Before Vue 3.5, Vue's own types drop the JSDoc of type-based props. The JSDoc then comes from the
     `defineProps<T>()` type argument and from the variable of each `defineModel()`.
   - Before Vue 3.5, the checker reads a script without `lang` as TypeScript. In JavaScript, Vue's
     `defineComponent` types infer the component instance as `any`, which has no props.
   - When the checker reads no props but the compiler finds some, the build logs a warning that names
     the component.
   - A prop is a model when the component emits `update:<prop>`. The usage snippet writes `v-model`
     for it.
   - The watch files are the SFC and the files its blocks load with `src`. Script imports reach the
     Rollup graph on their own.
4. The Vite build compiles the SFC. Template syntax errors fail it; type errors do not, as with
   `vite build`.
   - Each mount point gets its own application with reactive props. The client mount reads the props
     and models from the compiled component, as Vue normalizes its options, not from the build
     metadata. It ignores other args and binds each model.
   - A render updates only the args that changed, so the component keeps its state. A render that
     drops an arg creates a new application.
   - There is no server render yet. Vue SSR with hydration fits the same contract: a server bundle
     renders `markup`, and the mount calls `createSSRApp` when `hydrate` is true.
