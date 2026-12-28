import { availableParallelism } from 'os';
import { fromEnv } from './from-env';
import { resolveRegistryConnection } from '../registry/connection';
import { ClientConfig, Config, ResolvedConfig } from '../types/config';

export interface ImageStyle {
  name: string;
  style: string;
  height: number;
  width: number;
  description: string;
}

/** Whether the MCP endpoint is served. On unless `runtime.mcp` is explicitly `false`. */
export const isMcpEnabled = (config: Pick<Config, 'runtime'> | Pick<ResolvedConfig, 'runtime'> | null | undefined): boolean =>
  config?.runtime?.mcp !== false;

/** Resolved anonymous access settings. Off unless `runtime.anonymous.mcp` is `true`. */
export interface AnonymousAccessSettings {
  mcp: boolean;
  requestsPerMinute: number;
  requestsPerDay: number;
}

export const DEFAULT_ANONYMOUS_REQUESTS_PER_MINUTE = 60;
export const DEFAULT_ANONYMOUS_REQUESTS_PER_DAY = 10000;

const positiveInteger = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback;

export const resolveAnonymousAccess = (
  config: Pick<Config, 'runtime'> | Pick<ResolvedConfig, 'runtime'> | null | undefined
): AnonymousAccessSettings => {
  const anonymous = (config?.runtime as { anonymous?: Record<string, unknown> } | undefined)?.anonymous;
  return {
    mcp: anonymous?.mcp === true,
    requestsPerMinute: positiveInteger(anonymous?.requestsPerMinute, DEFAULT_ANONYMOUS_REQUESTS_PER_MINUTE),
    requestsPerDay: positiveInteger(anonymous?.requestsPerDay, DEFAULT_ANONYMOUS_REQUESTS_PER_DAY),
  };
};

/**
 * Most of a component build runs on the main thread. Parallel builds only fill the time spent waiting
 * for esbuild and Sass, so a higher default uses more memory but is not faster.
 */
export const DEFAULT_BUILD_CONCURRENCY = Math.min(4, availableParallelism());

export const defaultConfig = (): Config => ({
  integrations: {
    figma: {
      projectId: fromEnv('HANDOFF_FIGMA_PROJECT_ID', { default: null }),
      accessToken: fromEnv('HANDOFF_DEV_ACCESS_TOKEN', { default: null }),
    },
  },
  runtime: {
    mode: 'workspace',
    registryConnection: {
      url: fromEnv('HANDOFF_REGISTRY_URL', { default: '' }),
      accessToken: fromEnv('HANDOFF_REGISTRY_ACCESS_TOKEN', { default: '' }),
    },
    registry: {
      database: { url: fromEnv('DATABASE_URL') },
    },
  },
  exportsOutputDirectory: fromEnv('HANDOFF_OUTPUT_DIR', { default: 'exported' }),
  sitesOutputDirectory: fromEnv('HANDOFF_SITES_DIR', { default: 'out' }),
  useVariables: fromEnv('HANDOFF_USE_VARIABLES', { default: false }),
  build: {
    concurrency: fromEnv('HANDOFF_BUILD_CONCURRENCY', { default: DEFAULT_BUILD_CONCURRENCY }),
  },
  reactDocgen: {
    maxDepth: 7,
    excludeDirectories: ['dist', 'build', '.next'],
  },
  app: {
    theme: 'default',
    title: 'Handoff Design System',
    client: 'Handoff',
    google_tag_manager: null,
    attribution: true,
    type_copy: 'Almost before we knew it, we had left the ground.',
    type_sort: [
      'Heading 1',
      'Heading 2',
      'Heading 3',
      'Heading 4',
      'Heading 5',
      'Heading 6',
      'Paragraph',
      'Subheading',
      'Blockquote',
      'Input Labels',
      'Link',
    ],
    color_sort: ['primary', 'secondary', 'extra', 'system'],
    component_sort: ['primary', 'secondary', 'transparent'],
    base_path: '',
    breakpoints: {
      mobile: { size: 400, name: 'Mobile' },
      tablet: { size: 800, name: 'Medium' },
      desktop: { size: 1100, name: 'Large' },
    },
    ports: {
      app: fromEnv('HANDOFF_APP_PORT', { default: 3000 }),
      websocket: fromEnv('HANDOFF_WEBSOCKET_PORT', { default: 3001 }),
    },
  },
});

/**
 * Retrieves the client configuration from the provided handoff configuration.
 *
 * @param config - The full handoff Config object.
 * @returns The client configuration object.
 */
export const getClientConfig = (config: ResolvedConfig): ClientConfig => {
  const {
    app,
    exportsOutputDirectory,
    sitesOutputDirectory,
    assets_zip_links = { icons: null, logos: null },
    useVariables,
    runtime,
  } = config;

  const mode = runtime?.mode ?? 'workspace';
  // Connected-workspace affordance: only a workspace with a resolvable registry URL is "connected".
  // URL-only threshold (no token required) so the publish hint surfaces before the access token is
  // set. Never project the URL/token value itself — only this boolean crosses to the browser.
  const connected = mode === 'workspace' && Boolean(resolveRegistryConnection(config).url);

  return {
    app,
    exportsOutputDirectory,
    sitesOutputDirectory,
    assets_zip_links,
    useVariables,
    runtime: {
      mode,
      connected,
    },
  };
};
