import '../config/env';
import Handoff from '..';
import buildApp from '../app-builder';
import { getTokenSources, writeWorkspaceTokens } from '../token-sources';
import { Logger } from '../utils/logger';
import { applyWorkspaceAssets } from '../workspace-assets';
import { figmaExtract, resolveFigmaConnection, validateFigmaAuth } from './figma';
import { buildCustomFonts, buildStyles } from './styles';
import { validateHandoffRequirements } from './validation';

// Re-exports used by other modules
export { readPrevJSONFile, zip, zipAssets } from './archive';
export { buildComponents } from './components';
export { buildPatterns } from './patterns';

/**
 * Run the entire token pipeline:
 * 1. Validate runtime requirements
 * 2. Validate/prompt for Figma auth, unless workspace token sources are configured and Figma is not
 * 3. Extract data from Figma
 * 4. Merge workspace token sources (`tokens.sources`) into the documentation object
 * 5. Add the workspace icons and logos (`assets` config)
 * 6. Build custom fonts
 * 7. Build design token styles
 * 8. Optionally build the documentation app
 */
const pipeline = async (handoff: Handoff, build?: boolean) => {
  if (!handoff.config) {
    throw new Error('Handoff config not found');
  }
  await validateHandoffRequirements();
  const tokenSources = getTokenSources(handoff);
  const { projectId, accessToken } = resolveFigmaConnection(handoff.config);
  const useFigma = tokenSources.length === 0 || Boolean(projectId && accessToken);

  let documentationObject;
  if (useFigma) {
    Logger.success(`Starting Handoff Figma data pipeline. Checking for environment and config.`);
    await validateFigmaAuth(handoff);
    documentationObject = await figmaExtract(handoff);
  } else {
    Logger.info('Figma is not configured. Reading foundations from tokens.sources only.');
  }
  if (tokenSources.length > 0) {
    documentationObject = (await writeWorkspaceTokens(handoff, documentationObject)).documentationObject;
  }
  await applyWorkspaceAssets(handoff);
  await buildCustomFonts(handoff, documentationObject);
  await buildStyles(handoff, documentationObject);
  // await buildComponents(handoff);
  if (build) {
    await buildApp(handoff);
  }
};

export default pipeline;
