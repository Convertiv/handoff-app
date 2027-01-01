/**
 * Connected-workspace publish orchestration.
 *
 * `publish <catalog|pages> <id>` prepares one entity and uploads its record, source files, applicable
 * rendered artifacts, and build metadata through the shared registry client. A catalog item's lane
 * comes from its declaration, so the caller names items and this module resolves the lane.
 *
 * The build is targeted: a component builds the global artifacts + that component; a pattern builds
 * the global artifacts + the components it composes + the pattern itself. This is the smallest build
 * that still guarantees the entity's artifacts (and the shared artifacts they reference) are current.
 */

import Handoff from '../../index';
import { buildMainCss } from '../../transformers/preview/component/css';
import { buildMainJS } from '../../transformers/preview/component/javascript';
import processComponents, { ComponentBuildError } from '../../transformers/preview/component/builder';
import { PatternBuildError, processPatterns } from '../../transformers/preview/pattern/builder';
import { formatCount, formatNames } from '../../utils/duration';
import { Logger } from '../../utils/logger';
import { createRegistryClient, RegistryClientError, type RegistryClient } from '../client';
import { loginCommandHint, resolveAuthenticatedRegistryConnection, unusedLoginNote } from '../connection';
import type { EntitySummary, RegistryCapabilities, TransferEntityKind, TransferPackage } from '../transfer';
import { describeFailedItems } from '../failures';
import { quoteIds, selectIds, splitCatalogIds } from '../selection';
import { describePublishError, describeUploadFailure } from './errors';
import {
  assertRequiredArtifactsPresent,
  buildPublishPackage,
  findUnpublishedSources,
  fitsUploadLimit,
  MAX_PUBLISH_BODY_BYTES,
  PublishPackageError,
  splitPackageForUpload,
  type ArtifactBlob,
} from './package';
import { describeContents, PublishReport } from './report';

/** A connected-workspace configuration or precondition failure surfaced to the CLI. */
export class PublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PublishError';
  }
}

/**
 * Ensure this project may publish at all: a registry host stores and serves what was published to it,
 * so only a workspace runtime can be the source. Kept apart from the connection lookup because a dry
 * run still has to be refused on a registry host while needing no URL or token itself.
 */
export const assertPublishableWorkspace = (handoff: Handoff): void => {
  const mode = handoff.config?.runtime?.mode ?? 'workspace';
  if (mode !== 'workspace') {
    throw new PublishError(
      `publish is only available from a connected workspace (runtime.mode: "workspace"); this project is "${mode}". ` +
        'A registry host stores and serves what was published to it; it does not publish.'
    );
  }
};

/** The entity lanes a catalog run visits, in dependency order: a pattern composes components. */
const CATALOG_LANES = ['component', 'pattern'] as const;

const isCatalogLane = (kind: TransferEntityKind): boolean => CATALOG_LANES.some((lane) => lane === kind);

/**
 * Refuse a catalog run while the workspace declares one id twice. Discovery keeps the first
 * declaration and skips the rest, so a publish uploads a catalog that silently omits an item.
 */
const assertUniqueCatalogIds = (handoff: Handoff): void => {
  const duplicates = handoff.runtimeConfig?.duplicateCatalogIds ?? [];
  if (duplicates.length === 0) return;

  throw new PublishError(
    `Catalog id${duplicates.length > 1 ? 's' : ''} declared twice: ` +
      duplicates.map(({ id, kept, skipped }) => `"${id}" (${kept} and ${skipped})`).join('; ') +
      '. Give each catalog item a unique id.'
  );
};

/**
 * Ensure the workspace is a connected workspace able to publish: workspace runtime mode (registry
 * hosts do not publish) and a resolved registry URL + access token. Throws an actionable
 * {@link PublishError} naming the exact misconfiguration.
 */
export const resolveConnectionOrThrow = async (handoff: Handoff) => {
  assertPublishableWorkspace(handoff);

  const connection = await resolveAuthenticatedRegistryConnection(handoff.config, handoff.workingPath, handoff.getProfile());
  if (!connection.url) {
    throw new PublishError(
      `No registry is configured. Run \`${loginCommandHint(connection)}\`, set runtime.registryConnection.url, ` +
        `or set the "${connection.urlEnv}" environment variable to the base URL of the registry to publish to.`
    );
  }
  if (!connection.accessToken) {
    throw new PublishError(
      `No registry access token is configured. Run \`${loginCommandHint(connection)}\`, or set the ` +
        `"${connection.accessTokenEnv}" environment variable to a user-issued token for CI.${unusedLoginNote(connection)}`
    );
  }
  return connection;
};

/**
 * How a publish run reaches the registry. `client` is `null` on a dry run: the documented dry run
 * needs no registry URL or token, so it stops at the workspace guard and contacts nothing.
 */
export interface PublishTransport {
  client: RegistryClient | null;
  /** The registry URL, or a placeholder on a dry run. Used only in log lines and error messages. */
  url: string;
  /** The registry capabilities, read on the first package that needs them. */
  capabilities?: Promise<RegistryCapabilities>;
}

/**
 * Resolve the transport for a publish run. Shared by the entity, token and asset paths so the dry-run
 * short-circuit lives in one place instead of four call sites.
 */
export const resolveTransport = async (handoff: Handoff): Promise<PublishTransport> => {
  if (handoff.dryRun) {
    assertPublishableWorkspace(handoff);
    return { client: null, url: '(dry run)' };
  }
  const connection = await resolveConnectionOrThrow(handoff);
  return {
    client: createRegistryClient({ baseUrl: connection.url, accessToken: connection.accessToken }),
    url: connection.url,
  };
};

/** The largest artifact the registry accepts as a blob, or `undefined` when it accepts none. */
const readMaxArtifactBytes = async (transport: PublishTransport): Promise<number | undefined> => {
  // A dry run has no registry to ask, so it assumes a registry that accepts blobs up to the request limit.
  if (!transport.client) return MAX_PUBLISH_BODY_BYTES;
  if (!transport.capabilities) {
    transport.capabilities = transport.client.getCapabilities();
  }
  return (await transport.capabilities).artifactBlobs?.maxArtifactBytes;
};

const uploadArtifactBlobs = async (client: RegistryClient, blobs: ArtifactBlob[]): Promise<void> => {
  for (const blob of blobs) {
    await client.uploadAssetBlob(blob.hash, blob.contentType, blob.bytes);
  }
};

const readMissingBlobs = (error: unknown): string[] => {
  if (!(error instanceof RegistryClientError) || error.code !== 'bad_request') return [];
  const missing = error.details?.missing;
  return Array.isArray(missing) ? missing.filter((hash): hash is string => typeof hash === 'string') : [];
};

/**
 * Send one entity package. A package above the request limit first uploads its largest artifacts
 * as blobs, when the registry accepts them. The registry deletes those blobs once it stores the
 * artifacts, so a concurrent publish of the same content can remove a blob this one uploaded. The
 * registry then names the missing blobs, and this uploads them again and sends once more.
 *
 * On a dry run nothing is sent.
 */
const sendPackage = async (transport: PublishTransport, kind: TransferEntityKind, id: string, pkg: TransferPackage): Promise<void> => {
  const { client } = transport;
  const split = fitsUploadLimit(pkg) ? { pkg, blobs: [] } : splitPackageForUpload(kind, id, pkg, await readMaxArtifactBytes(transport));
  if (split.blobs.length > 0) Logger.debug(`${id}: ${formatCount(split.blobs.length, 'large artifact')} uploaded separately`);
  if (!client) return;

  await uploadArtifactBlobs(client, split.blobs);
  try {
    await client.publish(kind, id, split.pkg);
  } catch (error) {
    const missing = new Set(readMissingBlobs(error));
    const retry = split.blobs.filter((blob) => missing.has(blob.hash));
    if (retry.length === 0) throw error;
    await uploadArtifactBlobs(client, retry);
    await client.publish(kind, id, split.pkg);
  }
};

/** Run the smallest build that guarantees the selected entity's artifacts are current. */
const runTargetedBuild = async (handoff: Handoff, kind: TransferEntityKind, id: string): Promise<void> => {
  // Pages carry no rendered artifacts (raw markdown is rendered at runtime), so there is nothing to
  // build — the package is assembled directly from the discovered page record + its `.md`.
  if (kind === 'page') {
    if (!handoff.runtimeConfig?.entities.pages[id]) {
      throw new PublishPackageError(`Page "${id}" is not declared in this workspace.`);
    }
    return;
  }

  // Global artifacts first so generated HTML references `component/main.{css,js}` / `shared.css` only
  // when they actually exist.
  await buildMainJS(handoff);
  await buildMainCss(handoff);

  if (kind === 'component') {
    if (!handoff.runtimeConfig?.entities.components[id]) {
      throw new PublishPackageError(`Component "${id}" is not declared in this workspace.`);
    }
    await processComponents(handoff, id, undefined, { failOnError: true });
    return;
  }

  const pattern = handoff.runtimeConfig?.entities.patterns[id];
  if (!pattern) {
    throw new PublishPackageError(`Pattern "${id}" is not declared in this workspace.`);
  }
  // A pattern composes pre-built component preview HTML, so build the components it references first,
  // then compose just this pattern.
  const referencedComponentIds = new Set(pattern.components.map((ref) => ref.id));
  for (const componentId of Array.from(referencedComponentIds)) {
    if (handoff.runtimeConfig?.entities.components[componentId]) {
      await processComponents(handoff, componentId, undefined, { failOnError: true });
    }
  }
  await processPatterns(handoff, { onlyPatternIds: new Set([id]), failOnError: true });
};

const MAX_LISTED_FILES = 5;

/**
 * Describe the files that the given components use but no publish uploads. Components often share such
 * a file, so each file is listed once.
 */
const collectUnpublishedSources = async (handoff: Handoff, kind: TransferEntityKind, ids: string[]): Promise<string | undefined> => {
  if (kind !== 'component') return undefined;
  const componentIdsByFile = await findUnpublishedSources(handoff, ids);
  if (componentIdsByFile.size === 0) return undefined;

  const isSingle = componentIdsByFile.size === 1;
  const shown = Array.from(componentIdsByFile).slice(0, MAX_LISTED_FILES);
  const hiddenCount = componentIdsByFile.size - shown.length;
  return [
    `${formatCount(componentIdsByFile.size, 'file')} used by components ${isSingle ? 'is' : 'are'} not published`,
    ...shown.map(([file, componentIds]) => `${file}, used by ${formatNames(componentIds)}`),
    ...(hiddenCount > 0 ? [`and ${hiddenCount} more`] : []),
    `Only text source files in the directory of a catalog item are published. A checkout needs its own copy of ${isSingle ? 'this file' : 'these files'}.`,
  ].join('\n');
};

/**
 * Publish a single component, pattern, or page from a connected workspace. Components and patterns
 * receive a targeted build, while pages are packaged directly from their source.
 */
export const publishEntity = async (handoff: Handoff, kind: TransferEntityKind, id: string): Promise<void> => {
  if (isCatalogLane(kind)) assertUniqueCatalogIds(handoff);
  const transport = await resolveTransport(handoff);
  const { client, url } = transport;

  if (!handoff.skipBuild) {
    const endProgress = kind === 'page' ? undefined : Logger.progress(`Building ${id}`);
    try {
      await runTargetedBuild(handoff, kind, id);
    } finally {
      endProgress?.();
    }
  }

  const pkg = await buildPublishPackage(handoff, kind, id);
  assertRequiredArtifactsPresent(pkg);
  const unpublishedSources = await collectUnpublishedSources(handoff, kind, [id]);
  if (unpublishedSources) Logger.warn(unpublishedSources);

  const contents = describeContents(pkg.artifacts.length, pkg.files.length);
  const endProgress = client ? Logger.progress(`Publishing ${id} to ${url}`) : undefined;
  try {
    await sendPackage(transport, kind, id, pkg);
  } catch (error) {
    if (error instanceof RegistryClientError) {
      throw new PublishError(describeUploadFailure(error, url, 'package'));
    }
    throw error;
  } finally {
    endProgress?.();
  }

  Logger.success(client ? `Published ${id} to ${url} (${contents})` : `${id} would be published (${contents})`);
};

/** The published-content hash a bulk publish compares for skip-unchanged (artifact for rendered kinds, source for pages). */
const entityHash = (value: { artifactHash?: string; sourceHash?: string }): string | undefined => value.artifactHash ?? value.sourceHash;

/** What a bulk build could not build. Those entities are reported as failed and never uploaded. */
type BuildFailures = {
  componentIds: Set<string>;
  patternIds: Set<string>;
  /** Declarations that did not load, relative to the working directory. */
  invalidDeclarations: string[];
};

const NO_BUILD_FAILURES: BuildFailures = { componentIds: new Set(), patternIds: new Set(), invalidDeclarations: [] };

/**
 * A declaration that did not load has no id, so only a run that publishes every entity counts it. A
 * run with ids names an undeclared id as unknown instead. The build already logged the cause.
 */
const getInvalidDeclarations = (failures: BuildFailures, ids: string[] | undefined): string[] => (ids ? [] : failures.invalidDeclarations);

/**
 * Run one build covering every entity of the kind, so a bulk publish builds once instead of per id.
 * Pages carry no rendered artifacts. Components need the global artifacts + all components; patterns
 * additionally need all patterns composed (each references pre-built component HTML).
 *
 * A component or pattern that fails does not stop the run, so the entities that built still publish.
 */
const runBulkBuild = async (handoff: Handoff, kind: TransferEntityKind): Promise<BuildFailures> => {
  if (kind === 'page') {
    return NO_BUILD_FAILURES;
  }
  await buildMainJS(handoff);
  await buildMainCss(handoff);
  let failures = NO_BUILD_FAILURES;
  try {
    await processComponents(handoff, undefined, undefined, { failOnError: true });
  } catch (error) {
    if (!(error instanceof ComponentBuildError)) throw error;
    failures = { ...failures, componentIds: new Set(error.componentIds), invalidDeclarations: error.invalidDeclarations };
  }
  if (kind === 'pattern') {
    try {
      await processPatterns(handoff, { failOnError: true });
    } catch (error) {
      if (!(error instanceof PatternBuildError)) throw error;
      failures = { ...failures, patternIds: new Set(error.patternIds) };
    }
  }
  return failures;
};

const DID_NOT_BUILD = 'Did not build. See the errors above.';

const buildFailureOf = (handoff: Handoff, kind: TransferEntityKind, id: string, failures: BuildFailures): string | undefined => {
  if (kind === 'component') {
    return failures.componentIds.has(id) ? DID_NOT_BUILD : undefined;
  }
  if (kind === 'pattern') {
    const broken = (handoff.runtimeConfig?.entities.patterns[id]?.components ?? [])
      .map((ref) => ref.id)
      .filter((componentId) => failures.componentIds.has(componentId));
    if (broken.length) return `Uses components that did not build: ${Array.from(new Set(broken)).join(', ')}`;
    return failures.patternIds.has(id) ? DID_NOT_BUILD : undefined;
  }
  return undefined;
};

/** List every declared entity id of the kind from the workspace store. */
const listWorkspaceEntityIds = async (handoff: Handoff, kind: TransferEntityKind): Promise<string[]> => {
  const stores = { component: handoff.store.components, pattern: handoff.store.patterns, page: handoff.store.pages };
  const store = stores[kind];
  if (!store) {
    throw new PublishError(`Unknown entity kind "${kind}".`);
  }
  return (await store.list()).map((entity) => entity.id);
};

/**
 * Narrow the workspace's declared ids to the requested subset, naming any id that is not declared
 * here instead of silently publishing fewer entities than asked for.
 */
const selectEntityIds = (available: string[], requested: string[] | undefined, kind: TransferEntityKind): string[] => {
  const { selected, unknown } = selectIds(available, requested);
  if (unknown.length > 0) {
    throw new PublishError(
      `No ${kind} named ${unknown.map((id) => `"${id}"`).join(', ')} is declared in this workspace. ` +
        `Declared ${kind}s: ${available.join(', ') || '(none)'}.`
    );
  }
  return selected;
};

/**
 * Assemble and upload the selected entities of one kind. The caller runs the build, because a catalog
 * run covers both entity lanes from one build.
 *
 * A per-entity failure is collected and never aborts the rest. Failures are reported here, and their
 * ids are returned so the caller raises one error for the whole run.
 */
const uploadEntities = async (
  handoff: Handoff,
  transport: PublishTransport,
  kind: TransferEntityKind,
  ids: string[] | undefined,
  buildFailures: BuildFailures = NO_BUILD_FAILURES
): Promise<string[]> => {
  const { client, url } = transport;
  const targets = selectEntityIds(await listWorkspaceEntityIds(handoff, kind), ids, kind);
  if (targets.length === 0) return [];

  // Without a registry there is nothing to compare against, so a dry run reports every target.
  let remote: EntitySummary[] = [];
  if (client && !handoff.force) {
    try {
      remote = await client.listEntities(kind);
    } catch {
      // If the summary listing fails we simply publish everything (the server still overwrites in place).
      Logger.warn(`Could not compare the ${kind}s with the registry, so all of them are published`);
    }
  }
  const remoteHashById = new Map(remote.map((entry) => [entry.id, entityHash(entry)]));

  const report = new PublishReport({ noun: kind, ids: targets, url, isDryRun: handoff.dryRun });
  for (const id of targets) {
    const buildFailure = buildFailureOf(handoff, kind, id, buildFailures);
    if (buildFailure) {
      report.failed(id, buildFailure);
      continue;
    }
    try {
      const pkg = await buildPublishPackage(handoff, kind, id);
      assertRequiredArtifactsPresent(pkg);

      const remoteHash = remoteHashById.get(id);
      const localHash = entityHash(pkg.build);
      if (!handoff.force && remoteHash && localHash && remoteHash === localHash) {
        report.unchanged();
        continue;
      }

      await sendPackage(transport, kind, id, pkg);
      report.published(id, describeContents(pkg.artifacts.length, pkg.files.length));
    } catch (error) {
      report.failed(id, describePublishError(error, url, 'package'));
    }
  }

  const unpublishedSources = await collectUnpublishedSources(handoff, kind, report.publishedIds);
  if (unpublishedSources) report.warn(unpublishedSources);
  return report.finish();
};

/**
 * Publish the components, patterns or pages declared in this connected workspace: every one of the
 * kind, or only `ids` when given. Builds the kind once, assembles each entity's package, skips
 * entities whose content hash already matches the registry (unless `--force`), and reports
 * published/unchanged/failed counts. A per-entity failure is collected and never aborts the rest; the
 * run throws at the end if any entity failed.
 */
export const publishEntities = async (handoff: Handoff, kind: TransferEntityKind, ids?: string[]): Promise<void> => {
  if (isCatalogLane(kind)) assertUniqueCatalogIds(handoff);
  const transport = await resolveTransport(handoff);

  let buildFailures = NO_BUILD_FAILURES;
  if (!handoff.skipBuild) {
    buildFailures = await runBulkBuild(handoff, kind);
  }

  if ((await listWorkspaceEntityIds(handoff, kind)).length === 0) Logger.log(`No ${kind}s to publish`);
  const failed = [
    ...getInvalidDeclarations(buildFailures, ids),
    ...(await uploadEntities(handoff, transport, kind, ids, buildFailures)),
  ];
  if (failed.length > 0) throw new PublishError(describeFailedItems(failed, kind, 'publish'));
};

/**
 * Resolve which lane each requested catalog id belongs to. Without ids every lane runs in full. An
 * unknown id is reported against the whole catalog, because the caller never chose a lane to report
 * it against.
 */
const resolveCatalogLanes = async (handoff: Handoff, ids?: string[]): Promise<{ kind: TransferEntityKind; ids?: string[] }[]> => {
  if (!ids) {
    return CATALOG_LANES.map((kind) => ({ kind }));
  }

  const available = {
    component: await listWorkspaceEntityIds(handoff, 'component'),
    pattern: await listWorkspaceEntityIds(handoff, 'pattern'),
  };
  const { lanes, unknown, ambiguous } = splitCatalogIds(ids, available);

  if (ambiguous.length > 0) {
    throw new PublishError(
      `${quoteIds(ambiguous)} names both a component and a pattern in this workspace. Give each catalog item a unique id.`
    );
  }
  if (unknown.length > 0) {
    const declared = [...available.component, ...available.pattern];
    throw new PublishError(
      `No catalog item named ${quoteIds(unknown)} is declared in this workspace. ` +
        `Declared catalog items: ${declared.join(', ') || '(none)'}.`
    );
  }

  return CATALOG_LANES.map((kind) => ({ kind, ids: lanes[kind] })).filter((lane) => lane.ids.length > 0);
};

/**
 * Publish the catalog items declared in this connected workspace: every one, or only `ids` when
 * given. An item takes the component lane or the pattern lane depending on whether it declares an
 * implementation or a composition, so the caller names items and never names a lane.
 *
 * One build covers both lanes, because building the patterns already builds every component they
 * compose. A failing lane is reported and never aborts the other. The run throws at the end if any
 * item failed.
 */
export const publishCatalog = async (handoff: Handoff, ids?: string[]): Promise<void> => {
  assertUniqueCatalogIds(handoff);
  const transport = await resolveTransport(handoff);
  const lanes = await resolveCatalogLanes(handoff, ids);

  let buildFailures = NO_BUILD_FAILURES;
  if (!handoff.skipBuild) {
    // The pattern build runs the component build first, so one call covers both lanes.
    buildFailures = await runBulkBuild(handoff, 'pattern');
  }

  const catalogIds = await Promise.all(lanes.map((lane) => listWorkspaceEntityIds(handoff, lane.kind)));
  if (catalogIds.flat().length === 0) Logger.log('No catalog items to publish');

  const failed = [...getInvalidDeclarations(buildFailures, ids)];
  for (const lane of lanes) {
    failed.push(...(await uploadEntities(handoff, transport, lane.kind, lane.ids, buildFailures)));
  }
  if (failed.length > 0) throw new PublishError(describeFailedItems(failed, 'catalog item', 'publish'));
};
