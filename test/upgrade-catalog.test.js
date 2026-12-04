// Unit tests for `handoff-app upgrade:catalog`. Run with `npm run test:unit`, which builds dist/ first.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const ts = require('typescript');
const { convertDeclaration, exportNameFor, upgradeCatalog } = require('../dist/upgrade');

const convert = (source, fileName) => convertDeclaration(ts, source, fileName);
const converted = (source, fileName) => {
  const result = convert(source, fileName);
  assert.equal(result.status, 'converted', JSON.stringify(result));
  return result;
};

const REACT = `import { defineReactComponent } from 'handoff-app';
import Button from './Button';

// The main call to action.
export default defineReactComponent(Button, {
  id: 'button',
  title: 'Button',
  should_do: ['Use one primary button per view.'],
  should_not_do: ['Do not stack two primary buttons.'],
  entries: {
    component: './Button.tsx',
    scss: './button.scss',
  },
  previews: {
    default: {
      title: 'Default',
      values: {
        children: 'Save',
        size: {
          width: 'auto',
        },
      },
    },
    'with-icon': { title: 'With icon', args: { icon: 'plus' } },
    compact: {
      title: 'Compact',
      args: { size: 'sm' },
    },
  },
});
`;

test('defineReactComponent becomes defineCatalogItem from handoff-app/react', () => {
  const { output } = converted(REACT);
  assert.equal(
    output,
    `import { defineCatalogItem } from 'handoff-app/react';
import Button from './Button';

// The main call to action.
const item = defineCatalogItem({
  implementation: Button,
  id: 'button',
  name: 'Button',
  shouldDo: ['Use one primary button per view.'],
  shouldNotDo: ['Do not stack two primary buttons.'],
  entries: {
    scss: './button.scss',
  },
});

export default item;

export const Default = {
  name: 'Default',
  args: {
    children: 'Save',
    size: {
      width: 'auto',
    },
  },
};

export const WithIcon = { name: 'With icon', args: { icon: 'plus' } };

export const compact = {
  name: 'Compact',
  args: { size: 'sm' },
};
`
  );
});

test('reports the renamed preview keys', () => {
  assert.deepEqual(converted(REACT).previewRenames, { default: 'Default', 'with-icon': 'WithIcon' });
});

test('a converted file is current', () => {
  assert.deepEqual(convert(converted(REACT).output), { status: 'current' });
});

test('keeps double quotes', () => {
  const { output } = converted(REACT.replace(/'/g, '"'));
  assert.match(output, /^import \{ defineCatalogItem \} from "handoff-app\/react";/);
});

test('defineHandlebarsComponent in CommonJS takes the template as its implementation', () => {
  const { output } = converted(
    `const { defineHandlebarsComponent } = require('handoff-app');

module.exports = defineHandlebarsComponent({
  id: 'badge',
  name: 'Badge',
  renderer: 'handlebars',
  entries: { template: './badge.hbs', scss: './badge.scss' },
  previews: {
    primary: {
      title: 'Primary',
      values: { label: 'New' },
    },
  },
});
`,
    'badge.handoff.js'
  );
  assert.equal(
    output,
    `const { defineCatalogItem } = require('handoff-app/handlebars');

exports.default = defineCatalogItem({
  implementation: './badge.hbs',
  id: 'badge',
  name: 'Badge',
  entries: { scss: './badge.scss' },
});

exports.primary = {
  name: 'Primary',
  args: { label: 'New' },
};
`
  );
});

test('defineCsfComponent takes fromCSF and keeps no story entry', () => {
  const { output } = converted(`import { defineCsfComponent } from 'handoff-app';

export default defineCsfComponent({
  id: 'tag',
  name: 'Tag',
  entries: {
    story: './Tag.stories.tsx',
  },
});
`);
  assert.equal(
    output,
    `import { defineCatalogItem, fromCSF } from 'handoff-app/react';

export default defineCatalogItem({
  implementation: fromCSF('./Tag.stories.tsx'),
  id: 'tag',
  name: 'Tag',
});
`
  );
});

test('a CSF item with inline previews needs converting by hand', () => {
  const result = convert(`import { defineCsfComponent } from 'handoff-app';
export default defineCsfComponent({ name: 'Tag', entries: { story: './Tag.stories.tsx' }, previews: { a: { title: 'A' } } });
`);
  assert.equal(result.status, 'manual');
  assert.match(result.reasons[0], /story file/);
});

test('defineComponent picks the entry point from its renderer', () => {
  const source = (renderer, entry, file) => `const { defineComponent } = require('handoff-app');

module.exports = defineComponent({
  renderer: '${renderer}',
  id: 'card',
  name: 'Card',
  entries: {
    ${entry}: '${file}',
  },
});
`;
  assert.equal(
    converted(source('react', 'component', './Card.jsx'), 'card.handoff.js').output,
    `const { defineCatalogItem } = require('handoff-app/react');

exports.default = defineCatalogItem({
  implementation: './Card.jsx',
  id: 'card',
  name: 'Card',
});
`
  );
  assert.match(
    converted(source('handlebars', 'template', './card.hbs'), 'card.handoff.js').output,
    /require\('handoff-app\/handlebars'\)[\s\S]*implementation: '\.\/card\.hbs'/
  );
  assert.match(
    converted(source('csf', 'story', './Card.stories.jsx'), 'card.handoff.js').output,
    /defineCatalogItem, fromCSF[\s\S]*implementation: fromCSF\('\.\/Card\.stories\.jsx'\)/
  );
});

test('defineComponent without a renderer needs converting by hand', () => {
  const result = convert(`import { defineComponent } from 'handoff-app';
export default defineComponent({ name: 'Card', entries: { component: './Card.tsx' } });
`);
  assert.equal(result.status, 'manual');
  assert.match(result.reasons[0], /no renderer/);
});

test('definePattern becomes a composition with refs', () => {
  const { output, kind } = converted(`import { definePattern } from 'handoff-app';

const toolbar = definePattern({
  id: 'toolbar',
  name: 'Toolbar',
  components: [
    { id: 'button', preview: 'default', args: { children: 'Save' } },
    { id: 'badge' },
  ],
});

export default toolbar;
`);
  assert.equal(kind, 'pattern');
  assert.equal(
    output,
    `import { defineCatalogItem } from 'handoff-app/pattern';

const toolbar = defineCatalogItem({
  id: 'toolbar',
  name: 'Toolbar',
  composition: [
    { ref: 'button', preview: 'default', args: { children: 'Save' } },
    { ref: 'badge' },
  ],
});

export default toolbar;
`
  );
});

test('a composition follows a renamed preview', () => {
  const result = convertDeclaration(
    ts,
    `import { definePattern } from 'handoff-app';
export default definePattern({ name: 'Toolbar', components: [{ id: 'button', preview: 'default' }, { id: 'badge', preview: 'default' }] });
`,
    'toolbar.handoff.ts',
    { previewRenames: new Map([['button', { default: 'Default' }]]) }
  );
  assert.match(result.output, /\{ ref: 'button', preview: 'Default' \}, \{ ref: 'badge', preview: 'default' \}/);
  assert.match(result.notes[0], /Default of button/);
});

test('does not collide with an existing item variable or a declared preview name', () => {
  const withItem = converted(REACT.replace("import Button from './Button';", "import Button from './Button';\nconst item = { a: 1 };"));
  assert.match(withItem.output, /const catalogItem = defineCatalogItem\(\{/);
  assert.match(withItem.output, /export default catalogItem;/);
  assert.match(withItem.output, /const item = \{ a: 1 \};/);

  const shadowed = convert(REACT.replace("import Button from './Button';", "import Button from './Button';\nconst compact = true;"));
  assert.equal(shadowed.status, 'manual');
  assert.match(shadowed.reasons[0], /compact/);
});

test('previews built at run time need converting by hand', () => {
  const mapped = convert(`import { defineReactComponent } from 'handoff-app';
import Slider from './Slider';
const sizes = ['sm', 'lg'];
export default defineReactComponent(Slider, {
  name: 'Slider',
  entries: { component: './Slider.tsx' },
  previews: Object.fromEntries(sizes.map((size) => [size, { title: size, args: { size } }])),
});
`);
  assert.equal(mapped.status, 'manual');
  assert.match(mapped.reasons[0], /^line 7: previews are built at run time/);

  const spread = convert(REACT.replace('  previews: {\n', '  previews: {\n    ...shared,\n'));
  assert.equal(spread.status, 'manual');
  assert.match(spread.reasons[0], /run time/);
});

test('conflicting old and new fields need converting by hand', () => {
  const result = convert(REACT.replace("  title: 'Button',\n", "  title: 'Button',\n  name: 'Button',\n"));
  assert.equal(result.status, 'manual');
  assert.match(result.reasons[0], /both title and name/);
});

test('notes removed types that stay imported', () => {
  const result = converted(REACT.replace('{ defineReactComponent }', '{ defineReactComponent, type DeclarationPreview }'));
  assert.match(
    result.output,
    /^import \{ type DeclarationPreview \} from 'handoff-app';\nimport \{ defineCatalogItem \} from 'handoff-app\/react';/
  );
  assert.match(result.notes[0], /DeclarationPreview was removed/);
});

test('a file without prerelease helpers is current', () => {
  assert.deepEqual(
    convert(
      `import { defineCatalogItem } from 'handoff-app/react';\nexport default defineCatalogItem({ name: 'X', implementation: './X.tsx' });\n`
    ),
    {
      status: 'current',
    }
  );
});

test('export names', () => {
  assert.equal(exportNameFor('primary'), 'primary');
  assert.equal(exportNameFor('Primary'), 'Primary');
  assert.equal(exportNameFor('default'), 'Default');
  assert.equal(exportNameFor('with-icon'), 'WithIcon');
  assert.equal(exportNameFor('2up'), 'Preview2up');
});

test('upgradeCatalog: --check writes nothing; a write run converts and updates composition references', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-upgrade-'));
  try {
    fs.mkdirSync(path.join(dir, 'components', 'button'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'patterns', 'toolbar'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
    const button = path.join(dir, 'components', 'button', 'button.handoff.ts');
    const toolbar = path.join(dir, 'patterns', 'toolbar', 'toolbar.handoff.ts');
    // No id: the item takes the name of its directory.
    fs.writeFileSync(button, REACT.replace("  id: 'button',\n", ''));
    fs.writeFileSync(
      toolbar,
      `import { definePattern } from 'handoff-app';\nexport default definePattern({ name: 'Toolbar', components: [{ id: 'button', preview: 'with-icon' }] });\n`
    );
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'x.handoff.ts'), REACT);

    const check = upgradeCatalog(ts, [dir], { check: true });
    assert.equal(check.scanned, 2);
    assert.deepEqual(check.converted, [button, toolbar]);
    assert.match(fs.readFileSync(button, 'utf8'), /defineReactComponent/);

    const run = upgradeCatalog(ts, [dir]);
    assert.deepEqual(run.converted, [button, toolbar]);
    assert.match(fs.readFileSync(button, 'utf8'), /export const WithIcon/);
    assert.match(fs.readFileSync(toolbar, 'utf8'), /\{ ref: 'button', preview: 'WithIcon' \}/);
    assert.deepEqual(upgradeCatalog(ts, [dir], { check: true }).converted, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
