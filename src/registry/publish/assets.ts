/**
 * Connected-workspace asset publish orchestration.
 *
 * `publish assets [collection...]` runs a fresh build (`handoff.fetch()`), discovers the collections, and
 * uploads each changed one. A collection is skipped when its deterministic `sourceHash` is unchanged;
 * content transfers blob-by-blob (only hashes the registry lacks, since content-addressed dedup is the
 * per-blob skip-unchanged), and the manifest is finalized atomically only after its blobs exist.
 */

import Handoff from '../../index';
import type { AssetMetadata } from '../../store/types';
import { formatCount } from '../../utils/duration';
import { Logger } from '../../utils/logger';
import { ASSET_COLLECTIONS, isAssetCollection, type AssetCollection } from '../assets/sets';
import type { AssetCollectionSummary, AssetCollectionTransferPackage, AssetManifestEntry } from '../assets/transfer';
import { describeFailedItems } from '../failures';
import { selectIds } from '../selection';
import { describePublishError } from './errors';
import { PublishError, resolveTransport } from './index';
import { createCurrentBuild, hashPathValues } from './publish-build';
import { PublishReport } from './report';

/**
 * Deterministic collection hash over the path-sorted `(path, contentHash)` manifest. Order-
 * independent, so an unchanged collection hashes the same across rebuilds. Bytes aren't re-hashed
 * here; each asset already carries its blob hash.
 */
const hashCollection = (manifest: AssetMetadata[]): string => {
  return hashPathValues(manifest.map((asset) => ({ path: asset.path, value: asset.contentHash })));
};

const toManifestEntry = (asset: AssetMetadata): AssetManifestEntry => ({
  path: asset.path,
  name: asset.name,
  contentType: asset.contentType,
  size: asset.size,
  contentHash: asset.contentHash,
  metadata: asset.metadata ?? null,
});

/**
 * Publish all discovered asset collections, or a single collection when `collection` is given. Runs a
 * fresh build, skips collections whose content is unchanged on the registry, uploads only missing
 * blobs, and finalizes each manifest atomically. Throws at the end if any collection failed.
 */
export const publishAssets = async (handoff: Handoff, selection?: string[]): Promise<void> => {
  const { client, url } = await resolveTransport(handoff);
  const unsupported = selection?.filter((collection) => !isAssetCollection(collection)) ?? [];
  if (unsupported.length > 0) {
    throw new PublishError(
      `Unknown asset collection ${unsupported.map((name) => `"${name}"`).join(', ')}. ` +
        `Supported collections: ${ASSET_COLLECTIONS.join(', ')}.`
    );
  }

  if (!handoff.skipBuild) {
    await handoff.fetch();
  }

  const available = (await handoff.store.assets.listCollections()).filter(isAssetCollection);
  const selected = selectIds(available, selection).selected as AssetCollection[];
  const manifests = new Map<AssetCollection, AssetMetadata[]>();
  for (const collection of selected) {
    const manifest = await handoff.store.assets.listAssets(collection);
    if (manifest.length > 0) manifests.set(collection, manifest);
  }
  if (manifests.size === 0) {
    Logger.log('No assets to publish');
    return;
  }

  // Without a registry there is nothing to compare against, so a dry run reports every collection.
  let remote: AssetCollectionSummary[] = [];
  if (client) {
    try {
      remote = await client.listAssetCollections();
    } catch {
      Logger.warn('Could not compare the asset collections with the registry, so all of them are published');
    }
  }
  const remoteHashByCollection = new Map(remote.map((entry) => [entry.collection, entry.sourceHash]));

  const report = new PublishReport({ noun: 'asset collection', ids: [...manifests.keys()], url, isDryRun: handoff.dryRun });
  for (const [col, manifest] of manifests) {
    const sourceHash = hashCollection(manifest);
    if (remoteHashByCollection.get(col) === sourceHash) {
      report.unchanged();
      continue;
    }

    try {
      // Dedup by content hash: many paths may share bytes (identical icons, re-used archives).
      const byHash = new Map<string, AssetMetadata>();
      for (const asset of manifest) {
        if (!byHash.has(asset.contentHash)) byHash.set(asset.contentHash, asset);
      }
      // A dry run has no registry to ask, so every deduped blob counts as one that would upload.
      const missing = client ? await client.assetBlobHaveCheck(Array.from(byHash.keys())) : Array.from(byHash.keys());
      if (client) {
        for (const hash of missing) {
          const asset = byHash.get(hash);
          if (!asset) continue;
          const content = await handoff.store.assets.getAssetContent(col, asset.path);
          if (!content?.body) {
            throw new Error(`Could not read bytes for asset "${asset.path}" in collection "${col}".`);
          }
          await client.uploadAssetBlob(hash, content.contentType, content.body);
        }

        const pkg: AssetCollectionTransferPackage = {
          collection: col,
          build: createCurrentBuild({ sourceHash }),
          assets: manifest.map(toManifestEntry),
        };
        await client.publishAssetManifest(pkg);
      }
      // Without a registry, which files are new is unknown.
      report.published(col, `${formatCount(manifest.length, 'file')}${client ? `, ${missing.length} uploaded` : ''}`);
    } catch (error) {
      report.failed(col, describePublishError(error, url, 'asset collection'));
    }
  }

  const failed = report.finish();
  if (failed.length > 0) throw new PublishError(describeFailedItems(failed, 'asset collection', 'publish'));
};
