import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Types as CoreTypes } from 'handoff-core';
import { HandoffConfigError } from '../src/config/errors';
import { resolveTokenSources } from '../src/config/token-sources';
import { convertDtcg, nameParts, toCssColor, type DtcgDocument } from '../src/token-sources/dtcg';
import { mergeWorkspaceTokens } from '../src/token-sources/merge';
import { readTokenSources } from '../src/token-sources';

const fixture = path.join(__dirname, 'fixtures', 'token-sources');
const fixtureConfig = JSON.parse(fs.readFileSync(path.join(fixture, 'handoff.config.json'), 'utf8'));

const doc = (content: unknown, extra: Partial<DtcgDocument> = {}): DtcgDocument => ({
  file: 'test.tokens.json',
  content,
  sourceIndex: 0,
  ...extra,
});

const loadFixture = async () => convertDtcg(await readTokenSources(fixture, resolveTokenSources(fixtureConfig.tokens)));

describe('tokens.sources config', () => {
  it('returns an empty list when unset', () => {
    assert.deepEqual(resolveTokenSources(undefined), []);
    assert.deepEqual(resolveTokenSources({}), []);
  });

  it('rejects an unknown format and an empty include', () => {
    assert.throws(() => resolveTokenSources({ sources: [{ format: 'yaml' as 'dtcg', include: ['a'] }] }), HandoffConfigError);
    assert.throws(() => resolveTokenSources({ sources: [{ format: 'dtcg', include: [] }] }), /tokens\.sources\[0\]\.include/);
  });

  it('keeps the brand', () => {
    assert.equal(resolveTokenSources({ sources: [{ format: 'dtcg', include: ['a'], brand: ' brand-a ' }] })[0].brand, 'brand-a');
  });
});

describe('DTCG parsing', () => {
  it('reads colors with an inherited $type and skips types without a foundation page', () => {
    const result = convertDtcg([
      doc({ color: { $type: 'color', blue: { '600': { $value: '#2563eb' } } }, space: { sm: { $type: 'dimension', $value: '4px' } } }),
    ]);
    assert.equal(result.localStyles.color.length, 1);
    assert.deepEqual(result.skipped, { dimension: 1 });
    const [blue] = result.localStyles.color;
    assert.equal(blue.value, '#2563eb');
    assert.equal(blue.reference, 'color-blue-600');
    assert.equal(blue.sass, '$color-blue-600');
    assert.ok(blue.id.startsWith('dtcg:'));
  });

  it('reads the DTCG color object form', () => {
    assert.equal(toCssColor({ colorSpace: 'srgb', components: [1, 0, 0], hex: '#ff0000' }), '#ff0000');
    assert.equal(toCssColor({ colorSpace: 'srgb', components: [1, 0, 0], alpha: 0.5, hex: '#ff0000' }), '#ff000080');
    assert.equal(toCssColor({ colorSpace: 'oklch', components: [0.6, 0.1, 250] }), 'oklch(0.6 0.1 250)');
  });

  it('converts typography composites', async () => {
    const { localStyles } = await loadFixture();
    const large = localStyles.typography.find((type) => type.reference === 'typography-heading-large');
    assert.ok(large);
    assert.equal(large.name, 'Heading/Large');
    assert.equal(large.machine_name, 'large');
    assert.deepEqual(
      { ...large.values },
      {
        fontSize: 32,
        fontFamily: 'Example Sans',
        fontWeight: 700,
        lineHeight: '40px',
        lineHeightPx: 40,
        lineHeightPct: 125,
        letterSpacing: '-0.5',
      }
    );
    const body = localStyles.typography.find((type) => type.reference === 'typography-body-regular');
    assert.equal(body?.values.lineHeightPx, 24);
    assert.equal(body?.values.letterSpacing, '0.16');
  });

  it('converts shadows to effects', async () => {
    const { localStyles } = await loadFixture();
    const [card] = localStyles.effect;
    assert.equal(card.reference, 'effect-shadow-card');
    assert.deepEqual(card.effects, [
      { type: 'DROP_SHADOW', value: '0px 1px 3px 0px #18181b' },
      { type: 'INNER_SHADOW', value: 'inset 0px 1px 2px 0px rgba(0, 0, 0, 0.06)' },
    ]);
  });
});

describe('aliases', () => {
  it('resolves an alias, also inside a composite value', async () => {
    const { localStyles, warnings } = await loadFixture();
    assert.deepEqual(warnings, []);
    assert.equal(localStyles.color.find((color) => color.reference === 'color-teal-700')?.value, '#14b8a6');
    assert.match(localStyles.effect[0].effects[0].value, /#18181b$/);
  });

  it('resolves inside the own brand first, then shared tokens', async () => {
    const { localStyles } = await loadFixture();
    const value = (reference: string) => localStyles.color.find((color) => color.reference === reference)?.value;
    assert.equal(value('color-brand-a-semantic-primary'), '#6366f1');
    assert.equal(value('color-brand-b-semantic-primary'), '#f97316');
    assert.equal(value('color-brand-a-semantic-surface'), '#f4f4f5');
    assert.equal(value('color-brand-b-semantic-surface'), '#18181b');
  });

  it('reports a missing alias and a cycle, and keeps the other tokens', () => {
    const result = convertDtcg([
      doc({
        $type: 'color',
        ok: { $value: '#000000' },
        missing: { $value: '{nowhere.at.all}' },
        a: { $value: '{b}' },
        b: { $value: '{a}' },
      }),
    ]);
    assert.equal(result.localStyles.color.length, 1);
    assert.equal(result.warnings.length, 3);
    assert.match(result.warnings.join('\n'), /does not resolve/);
    assert.match(result.warnings.join('\n'), /alias cycle/);
  });
});

describe('groups and brands', () => {
  it('splits a path like a Figma style name and drops a leading type segment', () => {
    assert.deepEqual(nameParts(['color', 'blue', '600'], 'color'), {
      groups: ['Blue', '600'],
      group: 'blue',
      subgroup: null,
      name: '600',
      machineName: '600',
      path: ['600'],
    });
    const nested = nameParts(['neutral', 'text', 'muted-strong'], 'color');
    assert.equal(nested.group, 'neutral');
    assert.equal(nested.subgroup, 'text');
    assert.equal(nested.name, 'Muted Strong');
    assert.equal(nested.machineName, 'text-muted-strong');
  });

  it('keeps a type segment that is the only group', () => {
    assert.equal(nameParts(['shadow', 'card'], 'shadow').group, 'shadow');
  });

  it('makes the brand the top group and the token group the subgroup', async () => {
    const { localStyles } = await loadFixture();
    const primary = localStyles.color.find((color) => color.reference === 'color-brand-a-semantic-primary');
    assert.ok(primary);
    assert.equal(primary.group, 'brand-a');
    assert.equal(primary.subgroup, 'semantic');
    assert.equal(primary.name, 'Primary');
    assert.deepEqual(primary.groups, ['Brand A', 'Semantic', 'Primary']);
    const groups = new Set(localStyles.color.map((color) => color.group));
    assert.deepEqual([...groups].sort(), ['brand-a', 'brand-b', 'neutral', 'teal']);
  });

  it('gives two brands with the same token path distinct ids and references', async () => {
    const { localStyles } = await loadFixture();
    const primaries = localStyles.color.filter((color) => color.name === 'Primary');
    assert.equal(primaries.length, 2);
    assert.notEqual(primaries[0].id, primaries[1].id);
    assert.notEqual(primaries[0].reference, primaries[1].reference);
  });
});

describe('merge with Figma output', () => {
  const figmaColor = (name: string, value: string): CoreTypes.IColorObject => ({
    id: `1:${name}`,
    name,
    machineName: name,
    value,
    blend: null,
    group: 'teal',
    subgroup: null,
    groups: ['Teal', name],
    sass: `$color-teal-${name}`,
    reference: `color-teal-${name}`,
  });
  const figma: CoreTypes.IDocumentationObject = {
    timestamp: '2026-01-01T00:00:00.000Z',
    localStyles: { color: [figmaColor('500', '#000000'), figmaColor('900', '#111111')], typography: [], effect: [] },
    components: { button: { instances: [] } },
    assets: { icons: [], logos: [] },
  };

  it('keeps Figma tokens, lets a workspace token win a clash, and keeps components and assets', async () => {
    const { localStyles } = await loadFixture();
    const merged = mergeWorkspaceTokens(figma, localStyles);
    const teal500 = merged.localStyles!.color!.filter((color) => color.reference === 'color-teal-500');
    assert.equal(teal500.length, 1);
    assert.equal(teal500[0].value, '#14b8a6');
    assert.ok(merged.localStyles!.color!.some((color) => color.id === '1:900'));
    assert.deepEqual(merged.components, figma.components);
    assert.equal(merged.timestamp, figma.timestamp);
    assert.equal(merged.localStyles!.$map!.colors['1:900'].reference, 'color-teal-900');
  });

  it('is idempotent and drops workspace tokens that were removed from the files', async () => {
    const { localStyles } = await loadFixture();
    const once = mergeWorkspaceTokens(figma, localStyles);
    const twice = mergeWorkspaceTokens(once, localStyles);
    assert.deepEqual(twice, once);
    const removed = mergeWorkspaceTokens(once, { color: [], typography: [], effect: [] });
    assert.deepEqual(
      removed.localStyles!.color!.map((color) => color.id),
      ['1:900']
    );
  });

  it('builds a document from workspace tokens alone', async () => {
    const { localStyles } = await loadFixture();
    const merged = mergeWorkspaceTokens(undefined, localStyles);
    assert.deepEqual(merged.assets, { icons: [], logos: [] });
    assert.deepEqual(merged.components, {});
    assert.equal(merged.localStyles!.color!.length, localStyles.color.length);
  });
});
