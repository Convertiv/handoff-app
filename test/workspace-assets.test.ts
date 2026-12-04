import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import fs from 'fs-extra';
import type Handoff from '../src';
import { applyWorkspaceAssets, LOGO_GUIDELINES_FILE } from '../src/workspace-assets';
import { parseIconifyId, renderFromCollection, resolveIconifySvg } from '../src/workspace-assets/iconify';
import {
  buildAssetIndex,
  mergeAssetCollection,
  readWorkspaceAssetSet,
  slugifyAssetId,
  toAssetObject,
} from '../src/workspace-assets/manifest';

const FIXTURE = path.resolve(__dirname, 'fixtures', 'workspace-assets');

const config = {
  icons: { dir: 'icons', manifest: 'icons/catalog.json', iconify: { fetch: false } },
  logos: { dir: 'logos', manifest: 'logos/logo-set.json' },
};

/** A copy of the fixture in a temp dir, plus the slice of `Handoff` the asset step uses. */
const makeWorkspace = async (assets: Partial<typeof config> | null = config) => {
  const workingPath = await fs.mkdtemp(path.join(os.tmpdir(), 'handoff-assets-'));
  await fs.copy(FIXTURE, workingPath);
  const outputPath = path.join(workingPath, 'exported');
  await fs.ensureDir(outputPath);
  let cleared = 0;
  const handoff = {
    workingPath,
    config: { assets: assets ?? undefined },
    getOutputPath: () => outputPath,
    getTokensFilePath: () => path.join(outputPath, 'tokens.json'),
    getIconsZipFilePath: () => path.join(outputPath, 'icons.zip'),
    getLogosZipFilePath: () => path.join(outputPath, 'logos.zip'),
    clearCaches: () => {
      cleared += 1;
    },
  } as unknown as Handoff;
  return { workingPath, outputPath, handoff, cleared: () => cleared };
};

describe('manifest', () => {
  it('slugifies ids from names, file names and Iconify ids', () => {
    assert.equal(slugifyAssetId('arrowRight.svg'), 'arrow-right');
    assert.equal(slugifyAssetId('Chevron Down'), 'chevron-down');
    assert.equal(slugifyAssetId('demo:home'), 'demo-home');
  });

  it('reads the folder and the manifest, and the manifest wins for the same file', () => {
    const set = readWorkspaceAssetSet(FIXTURE, config);
    assert.ok(set);
    const ids = set.icons.map((icon) => icon.id);
    assert.deepEqual(ids, ['circle', 'spark', 'demo-home', 'arrow-right', 'square']);
    const circle = set.icons.find((icon) => icon.id === 'circle')!;
    assert.equal(circle.group, 'Shapes');
    assert.deepEqual(circle.tags, ['round', 'dot']);
    const arrow = set.icons.find((icon) => icon.id === 'arrow-right')!;
    assert.equal(arrow.name, 'Arrow Right');
  });

  it('accepts the { source: { iconifyId }, category, usage } shape', () => {
    const set = readWorkspaceAssetSet(FIXTURE, config)!;
    const home = set.icons.find((icon) => icon.id === 'demo-home')!;
    assert.equal(home.iconify, 'demo:home');
    assert.equal(home.group, 'Navigation');
    assert.equal(home.description, 'Goes to the home page.');
  });

  it('reads logo variants and usage rules', () => {
    const set = readWorkspaceAssetSet(FIXTURE, config)!;
    assert.deepEqual(
      set.logos.map((logo) => [logo.id, logo.background ?? null]),
      [
        ['acme-primary', 'white'],
        ['acme-reversed', 'dark'],
        ['mark-mono', null],
      ]
    );
    assert.deepEqual(set.logoGuidelines, {
      name: 'Acme',
      description: 'The Acme wordmark and its variants.',
      clearSpace: "Keep space equal to the mark's height on all sides.",
      minWidth: '64px',
      donts: ['Do not stretch the logo.', 'Do not recolor the logo.'],
    });
  });

  it('returns null when assets is not configured', () => {
    assert.equal(readWorkspaceAssetSet(FIXTURE, undefined), null);
    assert.equal(readWorkspaceAssetSet(FIXTURE, {}), null);
  });

  it('rejects an entry with no source', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-assets-'));
    fs.writeJSONSync(path.join(dir, 'icons.json'), [{ id: 'empty' }]);
    assert.throws(() => readWorkspaceAssetSet(dir, { icons: { manifest: 'icons.json' } }), /no file, svg or iconify source/);
  });

  it('builds a search index the icons page can match', () => {
    assert.equal(
      buildAssetIndex({ id: 'demo-home', name: 'Home', group: 'Navigation', tags: ['house'] }),
      'demo home home navigation house'
    );
  });

  it('merges workspace assets: replaces by id in place, appends new ones, drops earlier workspace entries', () => {
    const figma = [
      { path: 'a.svg', name: 'A', icon: 'a', index: 'a', size: 1, data: '<svg/>' },
      { path: 'b.svg', name: 'B', icon: 'b', index: 'b', size: 1, data: '<svg/>' },
    ];
    const stale = { ...toAssetObject({ id: 'gone', name: 'Gone', tags: [] }, '<svg/>') };
    const local = [
      toAssetObject({ id: 'b', name: 'B local', tags: [] }, '<svg id="b"/>'),
      toAssetObject({ id: 'c', name: 'C', tags: [] }, '<svg/>'),
    ];
    const merged = mergeAssetCollection([...figma, stale], local);
    assert.deepEqual(
      merged.map((asset) => [asset.icon, asset.name]),
      [
        ['a', 'A'],
        ['b', 'B local'],
        ['c', 'C'],
      ]
    );
  });
});

describe('iconify', () => {
  it('parses ids', () => {
    assert.deepEqual(parseIconifyId('mdi:home-outline'), { prefix: 'mdi', name: 'home-outline' });
    assert.equal(parseIconifyId('not an id'), null);
  });

  it('renders an icon and follows an alias', () => {
    const svg = renderFromCollection(
      { prefix: 'demo', width: 24, height: 24, icons: { a: { body: '<path/>' } }, aliases: { b: { parent: 'a' } } },
      'b'
    );
    assert.equal(svg, '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24"><path/></svg>');
  });

  it('resolves from an installed package and does not fetch when fetching is off', async () => {
    const options = { workingPath: FIXTURE, cacheDir: path.join(os.tmpdir(), 'handoff-iconify-none'), allowFetch: false };
    assert.match(await resolveIconifySvg('demo:home', options), /<path d="M3 11l9-8 9 8v10H3z"\/>/);
    await assert.rejects(resolveIconifySvg('demo:missing', options), /Install @iconify-json\/demo/);
  });
});

describe('applyWorkspaceAssets', () => {
  it('writes the outputs fetch writes, without a Figma export', async () => {
    const { workingPath, outputPath, handoff, cleared } = await makeWorkspace();
    await applyWorkspaceAssets(handoff);

    const tokens = await fs.readJSON(path.join(outputPath, 'tokens.json'));
    assert.equal(tokens.assets.icons.length, 5);
    assert.equal(tokens.assets.logos.length, 3);
    assert.ok(tokens.assets.icons.every((icon: { data: string }) => icon.data.startsWith('<svg')));
    assert.deepEqual(tokens.localStyles, { color: [], typography: [], effect: [] });

    const api = path.join(workingPath, 'public', 'api');
    assert.equal((await fs.readJSON(path.join(api, 'assets', 'icons.json'))).length, 5);
    assert.ok(await fs.pathExists(path.join(api, 'assets', 'icons', 'demo-home.svg')));
    assert.ok(await fs.pathExists(path.join(api, 'assets', 'logos', 'acme-reversed.svg')));
    assert.match(await fs.readFile(path.join(api, 'icons-sprite.svg'), 'utf8'), /<symbol/);
    assert.ok((await fs.stat(path.join(outputPath, 'icons.zip'))).size > 0);
    assert.ok((await fs.stat(path.join(outputPath, 'logos.zip'))).size > 0);
    assert.equal((await fs.readJSON(path.join(outputPath, LOGO_GUIDELINES_FILE))).minWidth, '64px');
    assert.equal(cleared(), 1);
  });

  it('keeps Figma assets, lets a workspace asset win on a clash, and removes a deleted file on the next run', async () => {
    const { workingPath, outputPath, handoff } = await makeWorkspace();
    const figmaIcon = { path: 'circle.svg', name: 'Figma Circle', icon: 'circle', index: 'circle', size: 6, data: '<svg/>' };
    const figmaOnly = { path: 'figma-only.svg', name: 'Figma Only', icon: 'figma-only', index: 'figma only', size: 6, data: '<svg/>' };
    await fs.writeJSON(path.join(outputPath, 'tokens.json'), {
      timestamp: 'x',
      localStyles: { color: [{ name: 'Brand' }], typography: [], effect: [] },
      components: {},
      assets: { icons: [figmaIcon, figmaOnly], logos: [] },
    });

    await applyWorkspaceAssets(handoff);
    let tokens = await fs.readJSON(path.join(outputPath, 'tokens.json'));
    assert.deepEqual(tokens.localStyles.color, [{ name: 'Brand' }]);
    assert.deepEqual(
      tokens.assets.icons.slice(0, 2).map((icon: { name: string }) => icon.name),
      ['Circle', 'Figma Only']
    );

    await fs.remove(path.join(workingPath, 'icons', 'square.svg'));
    await applyWorkspaceAssets(handoff);
    tokens = await fs.readJSON(path.join(outputPath, 'tokens.json'));
    assert.ok(!tokens.assets.icons.some((icon: { icon: string }) => icon.icon === 'square'));
    assert.ok(!(await fs.pathExists(path.join(workingPath, 'public', 'api', 'assets', 'icons', 'square.svg'))));
  });

  it('leaves a collection alone when it has no workspace source', async () => {
    const { outputPath, handoff } = await makeWorkspace({ icons: config.icons });
    const figmaLogo = { path: 'figma-logo.svg', name: 'Figma Logo', icon: 'figma-logo', index: 'figma logo', size: 6, data: '<svg/>' };
    await fs.writeJSON(path.join(outputPath, 'tokens.json'), {
      localStyles: {},
      components: {},
      assets: { icons: [], logos: [figmaLogo] },
    });
    await applyWorkspaceAssets(handoff);
    const tokens = await fs.readJSON(path.join(outputPath, 'tokens.json'));
    assert.deepEqual(tokens.assets.logos, [figmaLogo]);
    assert.ok(!(await fs.pathExists(path.join(outputPath, 'logos.zip'))));
  });

  it('does nothing when assets is not configured', async () => {
    const { outputPath, handoff } = await makeWorkspace(null);
    await applyWorkspaceAssets(handoff);
    assert.ok(!(await fs.pathExists(path.join(outputPath, 'tokens.json'))));
  });
});
