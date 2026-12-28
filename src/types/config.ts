import type { EnvValue, EnvSecret, RuntimeEnvReference } from '../config/from-env';
import type { ScreenDeclaration } from '../screens/define';
import { BuildOptions } from 'esbuild';
import type Handlebars from 'handlebars';
import { Types as HandoffTypes } from 'handoff-core';
import { InlineConfig } from 'vite';
import { SlotMetadata } from '../transformers/preview/component';
import { ComponentListObject, PageListObject, PatternListObject, TransformComponentTokensResult } from '../transformers/preview/types';
import { ValidationResult } from './preview';

export interface ImageStyle {
  name: string;
  style: string;
  height: number;
  width: number;
  description: string;
}

export interface TransformerConfig {
  /**
   * Reference to the transformer function from CoreTransformers
   * @example transformer: CoreTransformers.ScssTransformer
   */
  transformer: (options?: HandoffTypes.IHandoffTransformerOptions) => HandoffTypes.IHandoffTransformer;
  outDir: string;
  format: string;
}

export interface PipelineConfig {
  /**
   * List of transformers to be used in the build pipeline
   * Each transformer should specify the transformer function, output directory, and format
   * @example
   * ```typescript
   * transformers: [
   *   {
   *     transformer: Transformers.ScssTransformer,
   *     outDir: 'scss',
   *     format: 'scss'
   *   }
   * ]
   * ```
   */
  transformers?: TransformerConfig[];
}

export interface Breakpoints {
  mobile: { size: number; name: string };
  tablet: { size: number; name: string };
  desktop: { size: number; name: string };
}

/** Context passed to the `registerHandlebarsHelpers` config hook after built-in helpers (`field`, `eq`) are registered for a preview render. */
export type RegisterHandlebarsHelpersContext = {
  handlebars: typeof Handlebars;
  componentId: string;
  properties: { [key: string]: SlotMetadata };
  injectFieldWrappers: boolean;
};

export interface NextAppConfig {
  theme?: string;
  title?: string;
  client?: string;
  google_tag_manager?: string | null | undefined;
  googleTagManager?: string | null | undefined;
  type_copy?: string;
  typeCopy?: string;
  type_sort?: string[];
  typeSort?: string[];
  color_sort?: string[];
  colorSort?: string[];
  /** Omit to keep the defaults; a declared block merges onto them rather than replacing them. */
  breakpoints?: Breakpoints;
  component_sort?: string[];
  componentSort?: string[];
  base_path?: string;
  basePath?: string;
  /** @default true */
  attribution?: boolean;
  /** Label of the top-nav item that leads to the screens. @default 'Tools' */
  screensTitle?: string;
  ports?: {
    app: EnvValue<number>;
    websocket: EnvValue<number>;
  };
}

/**
 * Configuration for entry points to assets and components that will be built.
 */
export interface ConfigEntries {
  /**
   * Path to the main SCSS entry file
   * @example "styles/main.scss"
   */
  scss?: string;
  /**
   * Path to the main JavaScript entry file
   * @example "scripts/main.js"
   */
  js?: string;
}

/** Catalog item registration. */
export interface ConfigCatalog {
  /**
   * Directories to search for catalog items. A path is either an item directory or a collection
   * directory whose subdirectories are each treated as an item.
   * @example ["components", "patterns"]
   */
  include?: string[];
}

/** A screen: a view in the docs app, from a workspace directory or an npm package. */
export type { ScreenDeclaration };

/** Runtime mode. Resolved solely from `runtime.mode`; never inferred from env vars or connection settings. */
export type RuntimeMode = 'workspace' | 'registry';

/** Format used when synthesizing local workspace declarations. */
export type DeclarationFormat = 'ts' | 'js' | 'cjs';

/** How a connection's credential is supplied. Declared, never inferred from a missing key. */
export type AiCredentialKind = 'service' | 'user' | 'none';

/**
 * An email option: a literal, baked into the build, or an environment reference, read by the deployed
 * app at request time.
 */
export type HandoffEmailOption<T> = T | RuntimeEnvReference<T>;

interface HandoffEmailBase {
  /** Sender address, such as `Handoff <no-reply@example.com>`. Use a profile for per-environment values. */
  from?: string;
}

/** Send through an SMTP server, such as Amazon SES, SendGrid, Postmark, Mailgun or Microsoft 365. */
export interface HandoffSmtpEmail extends HandoffEmailBase {
  provider: 'smtp';
  options: {
    host: HandoffEmailOption<string>;
    /** @default 465, or 587 when `secure` is false */
    port?: HandoffEmailOption<number>;
    /**
     * Use TLS from the start of the connection. When false, the connection upgrades with STARTTLS if
     * the server offers it. @default true, or false when `port` is set to a port other than 465
     */
    secure?: HandoffEmailOption<boolean>;
    user?: HandoffEmailOption<string>;
    /** Environment reference to the SMTP password. */
    password?: RuntimeEnvReference<string>;
  };
}

/** Send through a server-only module that default-exports a `defineEmailProvider()` result. */
export interface HandoffCustomEmail extends HandoffEmailBase {
  provider: 'custom';
  /** Server-only module path. It must be its own file so the build can trace it into the deployed registry. */
  module: string;
  /**
   * Options passed to the provider factory. Literals are baked. Environment references are resolved
   * at request time. `apiKey` and `password` must be environment references.
   */
  options?: Record<string, unknown>;
}

/** Registry email settings. `provider` selects the shape of `options`. */
export type HandoffEmailConfig = HandoffSmtpEmail | HandoffCustomEmail;

/**
 * One AI connection the deployment declares. Connections are the whole surface: a reader can add a
 * key for a declared connection and nothing else, so the server never calls a URL a reader chose.
 *
 * Every connection speaks the OpenAI-compatible `/chat/completions` API. A provider that fits
 * nothing else names a server-only `module` instead of a `baseUrl`.
 */
export interface HandoffAiConnection {
  /** Stable id. A model is addressed as `<id>/<model>`. */
  id: string;
  /** Name shown to a reader in the model picker and on the account page. */
  label: string;
  /** OpenAI-compatible base URL, such as `https://api.openai.com/v1`. Omit only when `module` is set. */
  baseUrl?: string;
  /**
   * Server-only module path default-exporting a `defineAiProvider()` result, for a provider that is
   * not OpenAI-compatible. It must be its own file so the build can trace it into the deployed
   * registry.
   */
  module?: string;
  /**
   * Environment reference to the deployment's own key. Its presence makes the connection a service
   * key: the deployment pays and every reader can use it. The name is baked; the value is read at
   * request time and never leaves the server.
   */
  apiKey?: RuntimeEnvReference<string>;
  /**
   * Set to `'user'` when each reader supplies their own key. Without it, a connection that needs a
   * reader's key looks like one that needs none, and the reader gets a raw 401 instead of an
   * instruction.
   */
  credential?: 'user';
  /** The models this connection offers. A reader cannot use a model that is not listed. */
  models?: string[];
  /**
   * Options passed to a `module` provider factory. Literals are baked. Environment references are
   * resolved at request time, so secrets must be environment references.
   */
  options?: Record<string, unknown>;
}

/**
 * The AI assistant block. Presence of the block opts the build in, and `enabled: false` turns it
 * off. Like `mcp`, `enabled` is config-only and baked at build time, so a build without it leaves
 * out both the chat route and the header control rather than showing a control that fails.
 */
export interface HandoffAiConfig {
  /** @default true when the `ai` block is present */
  enabled?: boolean;
  /** Declared connections. Merged by `id` with any supplied through `HANDOFF_AI_CONNECTIONS`. */
  connections?: HandoffAiConnection[];
  /** The `<connectionId>/<model>` used when a reader has not picked one. */
  defaultModel?: string;
}

/**
 * Anonymous access to a registry. Off unless `mcp` is `true`.
 *
 * `mcp` lets a caller without a credential use the read-only tools of `/api/mcp/`. Tools that write
 * stay behind a token. The block is baked at build time. The deployment can pause anonymous access
 * without a rebuild: set `HANDOFF_ANONYMOUS_DISABLED=true` and anonymous calls get `401` again.
 */
export interface HandoffAnonymousAccessConfig {
  /** @default false */
  mcp?: boolean;
  /** Anonymous MCP requests one client address can make per minute. @default 60 */
  requestsPerMinute?: number;
  /** Anonymous MCP requests the whole deployment answers per UTC day. @default 10000 */
  requestsPerDay?: number;
}

/**
 * User-facing `runtime` configuration block. A single optional block that selects the runtime
 * mode and carries mode-specific host/connection settings.
 *
 * Note: this is the authored shape. {@link RuntimeConfig} is the separate, resolved post-discovery
 * shape used internally by the build/runtime.
 */
export interface HandoffRuntimeConfig {
  /**
   * The sole determinant of runtime mode. Defaults to `'workspace'` when omitted.
   * Mode is never inferred from environment variables, database settings, or token presence.
   */
  mode?: RuntimeMode;
  /**
   * Whether the app serves the `/api/mcp/` Model Context Protocol endpoint. Set to `false` to leave
   * the endpoint and the header affordance out of the build; the route then answers 404. Like
   * `mode`, this is config-only and baked at build time, so changing it needs a rebuild.
   * @default true
   */
  mcp?: boolean;
  /**
   * Access without a credential, for a public registry. Registry mode only; a workspace is already
   * open. See {@link HandoffAnonymousAccessConfig}.
   */
  anonymous?: HandoffAnonymousAccessConfig;
  /** The docs AI assistant. Omit the block to leave it out of the build. See {@link HandoffAiConfig}. */
  ai?: HandoffAiConfig;
  /** Workspace-mode settings. */
  workspace?: {
    entries?: ConfigEntries;
    declarationFormat?: DeclarationFormat;
  };
  /** Registry-mode host settings. Env-var values are stored as names, never as secrets. */
  registry?: {
    database?: {
      /** Environment reference to the database URL. @default fromEnv('DATABASE_URL') */
      url?: RuntimeEnvReference<string>;
      /**
       * PostgreSQL is the supported database. `driver` selects the built-in connection driver — how
       * to connect, not which engine — over the same package-owned Postgres schema and migrations.
       * @default "pg"
       */
      driver?: 'pg' | 'neon';
    };
    /**
     * Where published asset blobs (icons/logos/fonts/sprites/archives) are stored. Defaults to the
     * built-in PostgreSQL `bytea` store when omitted. Secrets are never persisted here - only the
     * *names* of the env vars their values are read from at request time.
     */
    assetStorage?: {
      /**
       * Active storage provider for new uploads. `database` keeps bytes inline in Postgres; use a
       * `custom` module for object storage.
       * @default "database"
       */
      provider?: 'database' | 'custom';
      /** For `provider: "custom"` - server-only module path default-exporting a `defineStorageProvider()` result. */
      module?: string;
      /** Max bytes kept inline in the database `bytea` column (larger uploads are rejected). @default 4194304 */
      maxInlineBytes?: number;
      /**
       * Options passed to the provider factory. Literals are baked. Environment references are resolved
       * at request time, so secrets must be environment references.
       */
      options?: Record<string, unknown>;
    };
    /**
     * Invitation and password-reset email. Email stays off until `from` is set and the required
     * options of the provider have values. Until then, invitation links are shown to an administrator.
     */
    email?: HandoffEmailConfig;
  };
  /**
   * Connected-workspace settings pointing at a remote registry. A connected workspace is
   * `mode: 'workspace'` plus this block — it is not a third runtime mode.
   */
  registryConnection?: {
    /** @default fromEnv('HANDOFF_REGISTRY_URL', { default: '' }) */
    url?: EnvValue<string>;
    /** @default fromEnv('HANDOFF_REGISTRY_ACCESS_TOKEN', { default: '' }) */
    accessToken?: EnvSecret<string>;
  };
}

/** Connections to external services. */
export interface ConfigIntegrations {
  /** The Figma file that `fetch` reads foundations from. In a terminal, `fetch` asks for an empty value. */
  figma?: {
    /** The Figma file ID. @default fromEnv('HANDOFF_FIGMA_PROJECT_ID', { default: null }) */
    projectId?: EnvValue<string | null>;
    /** A Figma personal access token. Accepts only an environment reference. @default fromEnv('HANDOFF_DEV_ACCESS_TOKEN', { default: null }) */
    accessToken?: EnvSecret<string | null>;
  };
}

/** A set of workspace token files that foundations are read from. */
export interface TokenSource {
  /** The file format. Only Design Tokens Community Group (DTCG) JSON is supported. */
  format: 'dtcg';
  /**
   * Glob patterns, relative to the working directory, that select the token files.
   * @example ["design-system/tokens/**\/*.tokens.json"]
   */
  include: string[];
  /** Glob patterns, relative to the working directory, that remove files from `include`. */
  exclude?: string[];
  /**
   * The brand that these tokens belong to. The brand becomes the top group of each token, so the
   * foundations pages show one group per brand (for example "brand-a" / "Primary" / "500").
   */
  brand?: string;
}

/** Workspace sources for foundation tokens (colors, typography, effects). */
export interface ConfigTokens {
  /**
   * Token files that `fetch`, `build`, `start` and `dev` read into `tokens.json`. They need no Figma
   * connection. When Figma is also configured, `fetch` merges both, and a workspace token replaces a
   * Figma token with the same reference.
   */
  sources?: TokenSource[];
}

/** A folder of SVG icons, with an optional manifest of names, tags and groups. */
export interface WorkspaceIconSource {
  /** Folder of `.svg` files, relative to the working directory. Each file is one icon, named after the file. */
  dir?: string;
  /**
   * JSON file, relative to the working directory: a list (or `{ icons: [...] }`) of
   * `{ id?, name?, file? | svg? | iconify?, group?, tags?, description? }`. Overrides the folder for the same id.
   */
  manifest?: string;
  /** Icons given as Iconify ids (`prefix:name`). */
  iconify?: {
    /**
     * Fetch an icon from the Iconify API when no installed `@iconify-json/<prefix>` or `@iconify/json`
     * package has it. Fetched icons are cached in `.handoff/.cache/iconify`. @default true
     */
    fetch?: boolean;
  };
}

/** A logo set: SVG variants, with optional usage rules. */
export interface WorkspaceLogoSource {
  /** Folder of `.svg` files, relative to the working directory. Each file is one variant. */
  dir?: string;
  /**
   * JSON file, relative to the working directory:
   * `{ name?, description?, clearSpace?, minWidth?, donts?, variants: [{ id?, name?, file? | svg?, description?, background? }] }`.
   */
  manifest?: string;
}

/** Icons and logos that live in the workspace instead of, or beside, the Figma file. */
export interface WorkspaceAssetsConfig {
  icons?: WorkspaceIconSource;
  logos?: WorkspaceLogoSource;
}

/** Usage rules for a logo set, shown on the logo page when present. */
export interface LogoGuidelines {
  name?: string;
  description?: string;
  /** Clear space rule, as text. */
  clearSpace?: string;
  /** Minimum display width, for example `80px`. */
  minWidth?: string;
  /** Things not to do with the logo. */
  donts: string[];
}

export interface Config {
  integrations?: ConfigIntegrations;
  /** Workspace token sources for foundations. */
  tokens?: ConfigTokens;
  exportsOutputDirectory?: EnvValue<string>;
  sitesOutputDirectory?: EnvValue<string>;
  useVariables?: EnvValue<boolean>;
  /** Settings of the workspace component build. They do not change its output. */
  build?: {
    /**
     * How many components build at the same time: a whole number, 1 or more. Set it to 1 when a build
     * hook cannot run for several components at once. Angular and Vue components always build one at
     * a time.
     * @default 4, or the number of CPU cores when that is lower
     */
    concurrency?: EnvValue<number>;
  };
  /**
   * Configuration for React component docs generation (handoff-docgen).
   */
  reactDocgen?: {
    /**
     * Maximum recursion depth for nested type traversal.
     * @default 7
     */
    maxDepth?: number;
    /**
     * Directory names to exclude while scanning for components.
     * @default ["dist", "build", ".next"]
     */
    excludeDirectories?: string[];
  };
  app?: NextAppConfig;
  /**
   * Configuration for the build pipeline
   */
  pipeline?: PipelineConfig;
  /**
   * Runtime configuration. `runtime.mode` is the sole determinant of runtime mode
   * (`workspace` | `registry`), defaulting to `workspace` when omitted.
   */
  runtime?: HandoffRuntimeConfig;
  /**
   * Configuration for entry points to assets and components that will be built
   */
  entries?: ConfigEntries;
  /**
   * Where catalog items are registered.
   */
  catalog?: ConfigCatalog;
  /**
   * Screens: views compiled into the docs app under `/screens/<id>`. A change to this list needs a
   * restart of `start` or `dev`.
   */
  screens?: ScreenDeclaration[];
  /**
   * Icons and logos from workspace files. `fetch`, `build`, `start` and `dev` add them to the Figma
   * assets; a workspace asset replaces a Figma asset with the same id. No Figma token is needed.
   */
  assets?: WorkspaceAssetsConfig;
  /**
   * Override URLs for the asset zip download links. When unset, each link defaults to the
   * basePath-aware asset route `{basePath}/api/docs/assets/{collection}/{collection}.zip`, served by
   * the docs read API in every runtime mode (from the DB in registry mode, from statically
   * materialized files in a static export).
   */
  assets_zip_links?: {
    /**
     * Override URL for the icons zip. Defaults to `/api/docs/assets/icons/icons.zip` (basePath-aware).
     */
    icons?: string;
    /**
     * Override URL for the logos zip. Defaults to `/api/docs/assets/logos/logos.zip` (basePath-aware).
     */
    logos?: string;
  };
  assetsZipLinks?: {
    icons?: string;
    logos?: string;
  };
  /**
   * Configuration hooks for extending functionality
   */
  hooks?: {
    /**
     * Optional validation callback for components
     * @param component - The component instance to validate
     * @returns A record of validation results where keys are validation types and values are detailed validation results
     * @example
     * ```typescript
     * validateComponent: async (component) => ({
     *   a11y: {
     *     description: 'Accessibility validation check',
     *     passed: true,
     *     messages: ['No accessibility issues found']
     *   },
     *   responsive: {
     *     description: 'Responsive design validation',
     *     passed: false,
     *     messages: ['Component breaks at mobile breakpoint']
     *   }
     * })
     * ```
     */
    validateComponent?: (component: TransformComponentTokensResult) => Promise<Record<string, ValidationResult>>;

    /**
     * Optional hook to override the SSR build configuration used in the ssrRenderPlugin
     *
     * Stylesheet loaders are re-applied after this hook, so a `.css`/`.scss`/`.sass` import stays out
     * of the JavaScript graph whatever the hook returns.
     * @param config - The default esbuild configuration
     * @returns Modified esbuild configuration
     * @example
     * ```typescript
     * ssrBuildConfig: (config) => {
     *   ... // Modify the esbuild config as needed
     *   return config;
     * }
     * ```
     */
    ssrBuildConfig?: (config: BuildOptions) => BuildOptions;

    /**
     * Optional hook to override the client-side build configuration used in the ssrRenderPlugin
     *
     * Angular client artifacts build with Vite, so `htmlBuildConfig` configures them instead.
     *
     * Stylesheet loaders are re-applied after this hook, so a `.css`/`.scss`/`.sass` import stays out
     * of the JavaScript graph whatever the hook returns.
     * @param config - The default esbuild configuration
     * @returns Modified esbuild configuration
     * @example
     * ```typescript
     * clientBuildConfig: (config) => {
     *   ... // Modify the esbuild config as needed
     *   return config;
     * }
     * ```
     */
    clientBuildConfig?: (config: BuildOptions) => BuildOptions;

    /**
     * Optional hook to specify which export property contains the schema
     * @param exports - The module exports object containing the schema
     * @returns The schema object from the exports
     * @example
     * ```typescript
     * getSchemaFromExports: (exports) => exports.customSchema || exports.default
     * ```
     */
    getSchemaFromExports?: (exports: any) => any;

    /**
     * Optional hook to transform the schema into properties
     * @param schema - The schema object to transform
     * @returns The transformed properties object
     */
    schemaToProperties?: (schema: any) => { [key: string]: SlotMetadata };

    /**
     * Optional hook to override the JavaScript Vite configuration
     * @param config - The default Vite configuration
     * @returns Modified Vite configuration
     * @example
     * ```typescript
     * jsBuildConfig: (config) => {
     *   ... // Modify the Vite config as needed
     *   return config;
     * }
     * ```
     */
    jsBuildConfig?: (config: InlineConfig) => InlineConfig;

    /**
     * Optional hook to override the CSS Vite configuration
     * @param config - The default Vite configuration
     * @returns Modified Vite configuration
     * @example
     * ```typescript
     * cssBuildConfig: (config) => {
     *   ... // Modify the Vite config as needed
     *   return config;
     * }
     * ```
     */
    cssBuildConfig?: (config: InlineConfig) => InlineConfig;

    /**
     * Optional hook to override the HTML Vite configuration
     *
     * For an Angular component, this build also compiles and bundles its client artifact.
     * @param config - The default Vite configuration
     * @returns Modified Vite configuration
     * @example
     * ```typescript
     * htmlBuildConfig: (config) => {
     *   ... // Modify the Vite config as needed
     *   return config;
     * }
     * ```
     */
    htmlBuildConfig?: (config: InlineConfig) => InlineConfig;

    /**
     * Optional hook invoked after Handoff registers built-in Handlebars helpers for
     * component preview HTML. Use `context.handlebars.registerHelper` to add or
     * replace helpers. Called once per preview render (per variation and inspect mode).
     *
     * @param context - Handlebars runtime, component id/properties, and whether
     *   inspect field wrappers are enabled for this render.
     * @example
     * ```typescript
     * registerHandlebarsHelpers: ({ handlebars, componentId }) => {
     *   handlebars.registerHelper('upperId', () => componentId.toUpperCase());
     * }
     * ```
     */
    registerHandlebarsHelpers?: (context: RegisterHandlebarsHelpersContext) => void;
  };
}

/**
 * Non-secret runtime values projected to the browser. Only the resolved {@link RuntimeMode}
 * crosses to the client; secrets and connection values never do.
 */
export interface ClientRuntimeConfig {
  mode: RuntimeMode;
  /**
   * True when the runtime is a connected workspace (`mode: 'workspace'` plus a resolvable
   * `registryConnection` URL). Non-secret: it never carries the URL or token value, only whether a
   * connection is configured. Drives the workspace-only publish affordance in the docs UI.
   */
  connected: boolean;
}

/** Values available after config loading. Deferred references retain their names. */
export type ResolvedConfig = Omit<
  Config,
  | 'integrations'
  | 'exportsOutputDirectory'
  | 'sitesOutputDirectory'
  | 'useVariables'
  | 'build'
  | 'app'
  | 'runtime'
> & {
  integrations?: { figma?: { projectId?: string | null; accessToken?: string | null } };
  exportsOutputDirectory?: string;
  sitesOutputDirectory?: string;
  useVariables?: boolean;
  build?: { concurrency?: number };
  app?: Omit<NextAppConfig, 'ports'> & { ports?: { app: number; websocket: number } };
  runtime?: Omit<HandoffRuntimeConfig, 'registryConnection'> & {
    registryConnection?: { url?: string; accessToken?: string };
  };
};

export type ClientConfig = Pick<
  ResolvedConfig,
  'app' | 'exportsOutputDirectory' | 'sitesOutputDirectory' | 'assets_zip_links' | 'useVariables'
> & {
  runtime: ClientRuntimeConfig;
};

export interface RuntimeConfigComponentOptions {
  cssRootClass?: string;
  tokenNameSegments?: string[];
  defaults: {
    [variantProperty: string]: string;
  };
  replace: { [variantProperty: string]: { [source: string]: string } };
}

export interface ConfigFileEntry {
  kind: string;
  entityId: string;
}

/** A catalog declaration skipped because another declaration already took its id. */
export interface DuplicateCatalogId {
  id: string;
  /** Absolute path of the declaration that owns the id. */
  kept: string;
  /** Absolute path of the declaration that was skipped. */
  skipped: string;
}

export interface InvalidDeclaration {
  /** The item directory name, which is the id until the declaration loads. */
  entityId: string;
  /** Absolute path of the declaration. */
  path: string;
  message: string;
}

export interface RuntimeConfig {
  /** Resolved absolute paths of the project-wide bundle entry points, from `config.entries`. */
  entries?: {
    scss?: string;
    js?: string;
  };
  /** Entities discovered from the workspace, keyed by id. Always present, possibly empty. */
  entities: {
    components: {
      [id: string]: ComponentListObject;
    };
    patterns: {
      [id: string]: PatternListObject;
    };
    pages: {
      [id: string]: PageListObject;
    };
  };
  /**
   * Catalog declarations skipped because their id was already taken. Always present, possibly empty.
   * Discovery is the only pass that sees both declarations, so publish reads the duplicates from here.
   */
  duplicateCatalogIds: DuplicateCatalogId[];
  /**
   * Catalog declarations that did not load. Always present, possibly empty. `start` retries them on
   * the next save; `build` and `publish` fail on them.
   */
  invalidDeclarations: InvalidDeclaration[];
  options: {
    [key: string]: RuntimeConfigComponentOptions;
  };
}

declare const config: Config;

export default config;
