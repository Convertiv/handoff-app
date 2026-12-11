// Config defaults and client config
export { defaultConfig, getClientConfig, isMcpEnabled, resolveAnonymousAccess, type AnonymousAccessSettings } from './defaults';
export type { ImageStyle } from './defaults';

// Environment files
export { loadProfileEnv } from './env';

// Config file loading
export { CONFIG_FILE_PREFERENCE, HandoffConfigError, initConfig, initConfigWithMetadata, resolveProfileSelection } from './loader';
export type { ConfigLoadContext } from './loader';

// Config helpers
export { defineConfig } from './helpers';

// Runtime config resolution
export { initRuntimeConfig } from './runtime';

// Registering catalog item directories under `catalog.include`
export { addToCatalog, isIncluded } from './catalog-include';
export type { AddToCatalogResult } from './catalog-include';

// Workspace token sources (`tokens.sources`)
export { resolveTokenSources } from './token-sources';
