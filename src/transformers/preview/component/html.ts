import react from '@vitejs/plugin-react';
import { Types as CoreTypes } from 'handoff-core';
import path from 'path';
import { InlineConfig, PluginOption, build as viteBuild } from 'vite';
import { BuildInputs, withBuildInputs } from '../../../cache/build-inputs';
import type { RendererKind, SourceFormat } from '../../../catalog/renderers';
import Handoff from '../../../index';
import { Logger } from '../../../utils/logger';
import { withPreservedNodeEnv } from '../../../utils/node-env';
import { angularRenderPlugins, csfRenderPlugin, handlebarsPreviewsPlugin, ssrRenderPlugin, vueRenderPlugins } from '../../plugins';
import viteBaseConfig from '../../vite-config';
import { logBuildError } from '../../utils/build-errors';
import { PREVIEW_ENTRY_ID } from '../../utils/render-shell';
import { WorkspaceSetupError } from '../../utils/workspace-packages';
import { getComponentOutputPath } from './api';
import { TransformComponentTokensResult } from '../types';

type PreviewPlugins = (
  data: TransformComponentTokensResult,
  components: CoreTypes.IDocumentationObject['components'] | undefined,
  handoff: Handoff
) => PluginOption[];

/**
 * Exactly one entry builds an item. A source format claims it before its renderer, because a CSF
 * item is also a React item and both plugins would write their own previews. The maps are
 * exhaustive, so a new renderer fails to compile until its previews are built.
 */
const FORMAT_PLUGINS: Record<SourceFormat, PreviewPlugins> = {
  csf: (data, components, handoff) => [csfRenderPlugin(data, components, handoff)],
};

const RENDERER_PLUGINS: Record<RendererKind, PreviewPlugins> = {
  handlebars: (data, components, handoff) => [handlebarsPreviewsPlugin(data, components, handoff)],
  react: (data, components, handoff) => [react(), ssrRenderPlugin(data, components, handoff)],
  angular: (data, components, handoff) => angularRenderPlugins(data, components, handoff),
  vue: (data, components, handoff) => vueRenderPlugins(data, components, handoff),
};

/**
 * Builds previews for components with Vite and the plugins of their renderer.
 *
 * @param data - The result of transforming component tokens.
 * @param handoff - The Handoff configuration object.
 * @param components - Optional file components object.
 * @param inputs - Collects the files that the build reads, for the build cache.
 * @returns A promise that resolves to the transformed component tokens result.
 * @throws Will throw an error if the Vite build process fails.
 *
 * @example
 * ```typescript
 * const result = await buildPreviews(transformedData, handoffConfig, fileComponents);
 * ```
 */
export const buildPreviews = async (
  data: TransformComponentTokensResult,
  handoff: Handoff,
  components?: CoreTypes.IDocumentationObject['components'],
  inputs?: BuildInputs
): Promise<TransformComponentTokensResult> => {
  if (!data.entries?.template) return data;

  const { renderer, sourceFormat } = data;

  const previewPlugins = sourceFormat ? FORMAT_PLUGINS[sourceFormat] : RENDERER_PLUGINS[renderer];
  if (!previewPlugins) {
    if (inputs) inputs.failed = true;
    Logger.error(
      `No preview support for renderer "${renderer}"${sourceFormat ? ` and source format "${sourceFormat}"` : ''}: ${data.entries.template}`
    );
    return data;
  }

  const plugins = [...(viteBaseConfig.plugins || []), ...previewPlugins(data, components, handoff)];

  try {
    let viteConfig: InlineConfig = {
      ...viteBaseConfig,
      // @ts-ignore - its easy to have mismatched types here
      plugins,
      build: {
        outDir: getComponentOutputPath(handoff),
        emptyOutDir: false,
        rollupOptions: {
          input: { [PREVIEW_ENTRY_ID]: PREVIEW_ENTRY_ID },
          // The entry of most renderers is an empty module, so an empty chunk is expected.
          onwarn: (warning, warn) => {
            if (warning.code !== 'EMPTY_BUNDLE') warn(warning);
          },
        },
      },
    };

    // Allow configuration to be modified through hooks
    if (handoff?.config?.hooks?.htmlBuildConfig) {
      viteConfig = handoff.config.hooks.htmlBuildConfig(viteConfig);
    }

    await withPreservedNodeEnv(() => viteBuild(withBuildInputs(viteConfig, inputs)));
  } catch (error) {
    if (inputs) inputs.failed = true;
    if (error instanceof WorkspaceSetupError && inputs) {
      inputs.setupError = error.message;
    } else {
      logBuildError(`Error building the previews of ${data.id} (${path.relative(handoff.workingPath, data.entries.template)})`, error);
    }
  }

  return data;
};

export default buildPreviews;
