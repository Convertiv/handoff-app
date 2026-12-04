import type * as TS from 'typescript';

/**
 * Converts a prerelease declaration (`defineReactComponent`, `defineHandlebarsComponent`,
 * `defineCsfComponent`, `defineComponent`, `definePattern` from `handoff-app`) to a catalog item, as
 * UPGRADE.md "Catalog items" describes. The conversion edits the source text in place, so comments,
 * quotes and formatting outside the changed fields stay as written.
 *
 * It never guesses. A declaration that it cannot convert exactly, such as previews built at run time,
 * comes back as `manual` with the reasons, and the file is left alone.
 */

export type ConvertResult =
  /** The file has no prerelease declaration. */
  | { status: 'current' }
  /**
   * `output` is the converted source. `notes` lists what to check by hand after the conversion.
   * `previewRenames` maps each preview key that became a different export name to that name, so the
   * compositions that reference the preview can follow.
   */
  | {
      status: 'converted';
      output: string;
      notes: string[];
      kind: 'component' | 'pattern';
      /** The literal `id` of the item, if the declaration sets one. */
      id?: string;
      previewRenames: Record<string, string>;
    }
  /** The file needs a conversion that cannot be done exactly. It is not changed. */
  | { status: 'manual'; reasons: string[] };

type Helper = 'defineReactComponent' | 'defineHandlebarsComponent' | 'defineCsfComponent' | 'defineComponent' | 'definePattern';

const HELPERS: readonly Helper[] = [
  'defineReactComponent',
  'defineHandlebarsComponent',
  'defineCsfComponent',
  'defineComponent',
  'definePattern',
];

/** Removed types that the old entry point exported, with the replacement UPGRADE.md names. */
const REMOVED_TYPES: Record<string, string> = {
  Component: 'CatalogItem',
  DeclarationPreview: 'CatalogPreview or Preview<typeof item>',
  PatternComponentRef: 'CompositionRef',
  ReactDeclarationConfig: 'the input type of defineCatalogItem',
  HandlebarsDeclarationConfig: 'the input type of defineCatalogItem',
  CsfDeclarationConfig: 'the input type of defineCatalogItem',
  GenericDeclarationConfig: 'the input type of defineCatalogItem, or CatalogItemMeta',
  GenericPatternDeclarationConfig: 'the input type of defineCatalogItem, or CatalogItemMeta',
};

const METADATA_RENAMES: Record<string, string> = { title: 'name', should_do: 'shouldDo', should_not_do: 'shouldNotDo' };
const PREVIEW_RENAMES: Record<string, string> = { title: 'name', values: 'args' };

const RESERVED = new Set(
  (
    'break case catch class const continue debugger default delete do else enum export extends false finally for function if import in ' +
    'instanceof new null return super switch this throw true try typeof var void while with yield let static implements interface package ' +
    'private protected public await'
  ).split(' ')
);

/** The export name for a preview key: the key itself when it is a valid export name, otherwise PascalCase. */
export const exportNameFor = (key: string): string => {
  if (/^[A-Za-z_$][\w$]*$/.test(key) && !RESERVED.has(key)) return key;
  const name = key
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join('');
  return !name || /^\d/.test(name) ? `Preview${name}` : name;
};

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** Apply non-overlapping edits to `text`, whose first character sits at `offset` in the source. */
const applyEdits = (text: string, edits: Edit[], offset = 0): string => {
  let out = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start - offset) + edit.text + out.slice(edit.end - offset);
  }
  return out;
};

class ManualConversion extends Error {}

const scriptKindFor = (ts: typeof TS, fileName: string): TS.ScriptKind => {
  if (/\.tsx$/.test(fileName)) return ts.ScriptKind.TSX;
  if (/\.ts$/.test(fileName)) return ts.ScriptKind.TS;
  if (/\.jsx$/.test(fileName)) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
};

export interface ConvertOptions {
  /**
   * Preview keys that other declarations renamed, by item id. A composition member that names one of
   * those previews is updated to the new export name.
   */
  previewRenames?: ReadonlyMap<string, Record<string, string>>;
}

/** Convert one declaration source. `ts` is the TypeScript compiler of the workspace. */
export const convertDeclaration = (
  ts: typeof TS,
  source: string,
  fileName = 'item.handoff.ts',
  options: ConvertOptions = {}
): ConvertResult => {
  try {
    return convert(ts, source, fileName, options);
  } catch (error) {
    if (error instanceof ManualConversion) return { status: 'manual', reasons: [error.message] };
    throw error;
  }
};

const convert = (ts: typeof TS, source: string, fileName: string, options: ConvertOptions): ConvertResult => {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKindFor(ts, fileName));
  const manual = (node: TS.Node | undefined, message: string): never => {
    const at = node ? sf.getLineAndCharacterOfPosition(node.getStart(sf)) : null;
    throw new ManualConversion(at ? `line ${at.line + 1}: ${message}` : message);
  };
  const text = (node: TS.Node) => node.getText(sf);
  const quote = (spec: TS.Expression) => (text(spec).startsWith('"') ? '"' : "'");
  const isHandoffModule = (node: TS.Node | undefined) => !!node && ts.isStringLiteral(node) && node.text === 'handoff-app';
  const isRequireOfHandoff = (node: TS.Node | undefined): node is TS.CallExpression =>
    !!node &&
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'require' &&
    isHandoffModule(node.arguments[0]);

  // --- Find the helpers the file binds, by local name ---------------------------------------------
  const helperByLocal = new Map<string, Helper>();
  const notes: string[] = [];
  let esmImport: TS.ImportDeclaration | undefined;
  let cjsImport: { statement: TS.VariableStatement; pattern: TS.ObjectBindingPattern; call: TS.CallExpression } | undefined;

  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) && isHandoffModule(statement.moduleSpecifier)) {
      const bindings = statement.importClause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const spec of bindings.elements) {
          const imported = (spec.propertyName ?? spec.name).text;
          if ((HELPERS as readonly string[]).includes(imported)) {
            helperByLocal.set(spec.name.text, imported as Helper);
            esmImport = statement;
          }
          if (REMOVED_TYPES[imported]) {
            notes.push(`${imported} was removed from handoff-app; use ${REMOVED_TYPES[imported]}.`);
          }
        }
      }
    }
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (isRequireOfHandoff(decl.initializer) && ts.isObjectBindingPattern(decl.name)) {
          for (const element of decl.name.elements) {
            const imported = element.propertyName && ts.isIdentifier(element.propertyName) ? element.propertyName.text : undefined;
            const local = ts.isIdentifier(element.name) ? element.name.text : undefined;
            const name = imported ?? local;
            if (name && local && (HELPERS as readonly string[]).includes(name)) {
              helperByLocal.set(local, name as Helper);
              if (statement.declarationList.declarations.length > 1)
                manual(statement, 'split the require of handoff-app into its own statement');
              cjsImport = { statement, pattern: decl.name, call: decl.initializer as TS.CallExpression };
            }
          }
        }
      }
    }
  }

  // --- Find the helper call, and the names the file already declares ------------------------------
  const calls: TS.CallExpression[] = [];
  const taken = new Set<string>();
  const visit = (node: TS.Node) => {
    if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && helperByLocal.has(node.expression.text)) calls.push(node);
      // `handoff.defineComponent(...)` through a namespace import or a whole-module require.
      if (ts.isPropertyAccessExpression(node.expression) && (HELPERS as readonly string[]).includes(node.expression.name.text)) {
        manual(node, `call ${node.expression.name.text} by its imported name, then run the upgrade again`);
      }
    }
    if (
      (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name)
    ) {
      taken.add(node.name.text);
    }
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) taken.add(node.name.text);
    if ((ts.isImportSpecifier(node) || ts.isImportClause(node) || ts.isNamespaceImport(node)) && node.name) taken.add(node.name.text);
    if ((ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node)) && node.name)
      taken.add(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);

  if (calls.length === 0) return { status: 'current' };
  if (calls.length > 1) manual(calls[1], 'a declaration file holds one catalog item; split the file');
  const call = calls[0];
  const helper = helperByLocal.get((call.expression as TS.Identifier).text)!;
  if (taken.has('defineCatalogItem')) manual(undefined, 'the file already binds defineCatalogItem; finish the conversion by hand');

  // --- Where the item is exported -----------------------------------------------------------------
  type ExportForm = 'esm' | 'cjs';
  const isModuleExportsTarget = (node: TS.Expression) =>
    ts.isPropertyAccessExpression(node) &&
    ts.isIdentifier(node.expression) &&
    ((node.expression.text === 'module' && node.name.text === 'exports') ||
      (node.expression.text === 'exports' && node.name.text === 'default'));
  const asExportAssignment = (statement: TS.Statement): TS.Expression | undefined => {
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) return statement.expression;
    return undefined;
  };
  const asCjsExport = (statement: TS.Statement): TS.BinaryExpression | undefined => {
    if (!ts.isExpressionStatement(statement) || !ts.isBinaryExpression(statement.expression)) return undefined;
    const binary = statement.expression;
    return binary.operatorToken.kind === ts.SyntaxKind.EqualsToken && isModuleExportsTarget(binary.left) ? binary : undefined;
  };

  /** The statement that holds the call, and the statement that exports the item (the same one, or a later `export default name`). */
  let holder: TS.Statement | undefined;
  let exporter: TS.Statement | undefined;
  let form: ExportForm | undefined;
  let boundName: string | undefined;
  for (const statement of sf.statements) {
    if (statement.pos <= call.pos && call.end <= statement.end) holder = statement;
  }
  if (holder && asExportAssignment(holder) === call) {
    exporter = holder;
    form = 'esm';
  } else if (holder && asCjsExport(holder)?.right === call) {
    exporter = holder;
    form = 'cjs';
  } else if (
    holder &&
    ts.isVariableStatement(holder) &&
    holder.declarationList.declarations.length === 1 &&
    holder.declarationList.declarations[0].initializer === call &&
    ts.isIdentifier(holder.declarationList.declarations[0].name)
  ) {
    boundName = holder.declarationList.declarations[0].name.text;
    for (const statement of sf.statements) {
      const esm = asExportAssignment(statement);
      if (esm && ts.isIdentifier(esm) && esm.text === boundName) {
        exporter = statement;
        form = 'esm';
      }
      const cjs = asCjsExport(statement);
      if (cjs && ts.isIdentifier(cjs.right) && cjs.right.text === boundName) {
        exporter = statement;
        form = 'cjs';
      }
    }
  }
  if (!holder || !exporter || !form) manual(call, `export the ${helper} call as the default export, then run the upgrade again`);

  // --- The config object --------------------------------------------------------------------------
  const configArg = helper === 'defineReactComponent' ? call.arguments[1] : call.arguments[0];
  if (helper === 'defineReactComponent' && (call.arguments.length !== 2 || !configArg))
    manual(call, 'defineReactComponent needs (Component, { ... })');
  if (!configArg || !ts.isObjectLiteralExpression(configArg)) manual(configArg ?? call, `the ${helper} config is not an object literal`);
  const config = configArg as TS.ObjectLiteralExpression;

  const propName = (p: TS.ObjectLiteralElementLike): string | undefined => {
    if (!p.name) return undefined;
    if (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name)) return p.name.text;
    return undefined;
  };
  const findProp = (object: TS.ObjectLiteralExpression, name: string) => object.properties.find((p) => propName(p) === name);
  for (const p of config.properties) {
    if (ts.isSpreadAssignment(p)) {
      notes.push(
        `The config spreads ${text(p.expression)}. Check that it has no renderer, previews, entries.component|template|story, title, should_do or should_not_do.`
      );
    } else if (!propName(p)) {
      manual(p, 'a computed config key cannot be converted');
    }
  }
  if (findProp(config, 'implementation') || findProp(config, 'composition'))
    manual(config, 'the config already has implementation or composition; finish it by hand');

  const edits: Edit[] = [];

  /** Range of a property, with its own line and trailing comma when it sits on a line of its own. */
  const removalRange = (p: TS.Node): Edit => {
    let start = p.getStart(sf);
    const comments = ts.getLeadingCommentRanges(source, p.getFullStart()) ?? [];
    if (comments.length) start = Math.min(start, comments[0].pos);
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const ownLine = /^[ \t]*$/.test(source.slice(lineStart, start));
    let end = p.getEnd();
    while (source[end] === ' ' || source[end] === '\t') end++;
    if (source[end] === ',') end++;
    if (ownLine) {
      let probe = end;
      while (source[probe] === ' ' || source[probe] === '\t') probe++;
      if (source[probe] === '\n') return { start: lineStart, end: probe + 1, text: '' };
      if (source[probe] === '\r' && source[probe + 1] === '\n') return { start: lineStart, end: probe + 2, text: '' };
    }
    while (source[end] === ' ' || source[end] === '\t') end++;
    return { start: ownLine ? lineStart : start, end, text: '' };
  };
  const rename = (p: TS.ObjectLiteralElementLike, to: string): Edit => {
    if (ts.isShorthandPropertyAssignment(p)) return { start: p.getStart(sf), end: p.getEnd(), text: `${to}: ${p.name.text}` };
    return { start: p.name!.getStart(sf), end: p.name!.getEnd(), text: to };
  };
  const renameAll = (object: TS.ObjectLiteralExpression, renames: Record<string, string>, where: string, into: Edit[]) => {
    for (const p of object.properties) {
      const name = propName(p);
      if (!name || !renames[name]) continue;
      if (findProp(object, renames[name])) manual(p, `${where} has both ${name} and ${renames[name]}; keep one`);
      into.push(rename(p, renames[name]));
    }
  };
  const initializerOf = (p: TS.ObjectLiteralElementLike | undefined): TS.Expression | undefined =>
    p && ts.isPropertyAssignment(p) ? p.initializer : undefined;

  // renderer: read it, then drop it.
  const rendererProp = findProp(config, 'renderer');
  let renderer: string | undefined;
  if (rendererProp) {
    const value = initializerOf(rendererProp);
    if (!value || !ts.isStringLiteralLike(value)) manual(rendererProp, 'renderer is not a string literal');
    renderer = (value as TS.StringLiteralLike).text;
    edits.push(removalRange(rendererProp));
  }

  // entries: take the implementation file out, keep the rest.
  const entriesProp = findProp(config, 'entries');
  const entryFiles: Record<string, TS.Expression> = {};
  if (entriesProp) {
    const entries = initializerOf(entriesProp);
    if (!entries || !ts.isObjectLiteralExpression(entries)) {
      if (helper !== 'definePattern') manual(entriesProp, 'entries is not an object literal');
    } else {
      const removed = entries.properties.filter((p) => ['component', 'template', 'story'].includes(propName(p) ?? ''));
      for (const p of removed) {
        const value = initializerOf(p);
        if (!value) manual(p, `entries.${propName(p)} must be written as a value`);
        entryFiles[propName(p)!] = value!;
      }
      if (entries.properties.some((p) => ts.isSpreadAssignment(p)))
        notes.push(`entries spreads a value. Check that it has no component, template or story.`);
      if (removed.length && removed.length === entries.properties.length) edits.push(removalRange(entriesProp));
      else edits.push(...removed.map(removalRange));
    }
  }

  // The implementation and the entry point it comes from.
  let entryPoint: 'react' | 'handlebars' | 'pattern';
  let implementation: string | undefined;
  let usesCsf = false;
  const fileFor = (key: 'component' | 'template' | 'story', label: string) => {
    if (!entryFiles[key]) manual(config, `${label} needs entries.${key} to name the implementation file`);
    return text(entryFiles[key]);
  };
  const effective = helper === 'defineComponent' ? renderer : undefined;
  if (helper === 'defineComponent' && !renderer) manual(config, 'defineComponent has no renderer, so the entry point cannot be chosen');
  if (helper === 'defineReactComponent') {
    entryPoint = 'react';
    implementation = text(call.arguments[0]);
  } else if (helper === 'defineHandlebarsComponent' || effective === 'handlebars') {
    entryPoint = 'handlebars';
    implementation = fileFor('template', helper);
  } else if (helper === 'defineCsfComponent' || effective === 'csf') {
    entryPoint = 'react';
    usesCsf = true;
    implementation = `fromCSF(${fileFor('story', helper)})`;
  } else if (effective === 'react') {
    entryPoint = 'react';
    implementation = fileFor('component', helper);
  } else if (helper === 'definePattern') {
    entryPoint = 'pattern';
  } else {
    manual(rendererProp, `renderer '${renderer}' has no catalog entry point`);
  }
  if (usesCsf && taken.has('fromCSF')) manual(undefined, 'the file already binds fromCSF; finish the conversion by hand');

  // Metadata renames.
  renameAll(config, METADATA_RENAMES, 'the config', edits);

  // Pattern members: components -> composition, id -> ref.
  const componentsProp = findProp(config, 'components');
  if (helper === 'definePattern') {
    if (!componentsProp) manual(config, 'definePattern has no components');
    const members = initializerOf(componentsProp);
    if (!members || !ts.isArrayLiteralExpression(members)) manual(componentsProp, 'components is not an array literal');
    for (const member of (members as TS.ArrayLiteralExpression).elements) {
      if (!ts.isObjectLiteralExpression(member)) manual(member, 'a composition member is built at run time; convert it by hand');
      const id = findProp(member as TS.ObjectLiteralExpression, 'id');
      if (findProp(member as TS.ObjectLiteralExpression, 'ref')) manual(member, 'a member has both id and ref; keep one');
      if (id) edits.push(rename(id, 'ref'));
      const refValue = initializerOf(id);
      const preview = findProp(member as TS.ObjectLiteralExpression, 'preview');
      const previewValue = initializerOf(preview);
      if (refValue && ts.isStringLiteralLike(refValue) && previewValue && ts.isStringLiteralLike(previewValue)) {
        const renamed = options.previewRenames?.get(refValue.text)?.[previewValue.text];
        if (renamed) {
          const q = text(previewValue)[0];
          edits.push({ start: previewValue.getStart(sf), end: previewValue.getEnd(), text: `${q}${renamed}${q}` });
          notes.push(`The composition now references preview ${renamed} of ${refValue.text}, which was ${previewValue.text}.`);
        }
      }
    }
    edits.push(rename(componentsProp!, 'composition'));
  }

  // Previews: become named exports, in source order.
  const previewsProp = findProp(config, 'previews');
  const previews: { key: string; exportName: string; body: string }[] = [];
  if (previewsProp) {
    if (usesCsf) manual(previewsProp, 'a CSF item takes its previews from the story file; move these previews there');
    const map = initializerOf(previewsProp);
    if (!map || !ts.isObjectLiteralExpression(map))
      manual(previewsProp, 'previews are built at run time; write each preview as a named export by hand');
    for (const p of (map as TS.ObjectLiteralExpression).properties) {
      const key = propName(p);
      const value = initializerOf(p);
      if (ts.isSpreadAssignment(p) || !key) manual(p, 'previews are built at run time; write each preview as a named export by hand');
      if (!value || !ts.isObjectLiteralExpression(value))
        manual(p, `preview ${key} is built at run time; write it as a named export by hand`);
      const body = value as TS.ObjectLiteralExpression;
      if (body.properties.some((f) => ts.isSpreadAssignment(f)))
        manual(p, `preview ${key} spreads a value; write it as a named export by hand`);
      const previewEdits: Edit[] = [];
      renameAll(body, PREVIEW_RENAMES, `preview ${key}`, previewEdits);
      const bodyText = applyEdits(text(body), previewEdits, body.getStart(sf));
      // Move the object from its depth in the map to the top level.
      const lineStart = source.lastIndexOf('\n', p.getStart(sf) - 1) + 1;
      const indent = /^[ \t]*/.exec(source.slice(lineStart))![0];
      const dedented = bodyText
        .split('\n')
        .map((line, i) => (i > 0 && line.startsWith(indent) ? line.slice(indent.length) : line))
        .join('\n');
      previews.push({ key: key!, exportName: exportNameFor(key!), body: dedented });
    }
    edits.push(removalRange(previewsProp));
  }

  // Export names must be unique and must not shadow what the file declares.
  const exportNames = new Set<string>();
  for (const preview of previews) {
    if (exportNames.has(preview.exportName)) manual(previewsProp, `two previews map to the export ${preview.exportName}; rename one`);
    if (form === 'esm' && taken.has(preview.exportName)) {
      manual(previewsProp, `preview ${preview.key} would export ${preview.exportName}, which the file already declares; rename one`);
    }
    exportNames.add(preview.exportName);
  }

  // --- Build the new call -------------------------------------------------------------------------
  if (implementation !== undefined) {
    const first = config.properties.find((p) => !edits.some((e) => e.start <= p.getStart(sf) && p.getEnd() <= e.end));
    const open = config.getStart(sf) + 1;
    const multiLine = first && sf.getLineAndCharacterOfPosition(first.getStart(sf)).line > sf.getLineAndCharacterOfPosition(open).line;
    if (first && multiLine) {
      const lineStart = source.lastIndexOf('\n', first.getStart(sf) - 1) + 1;
      const indent = /^[ \t]*/.exec(source.slice(lineStart))![0];
      edits.push({ start: lineStart, end: lineStart, text: `${indent}implementation: ${implementation},\n` });
    } else if (first) {
      edits.push({ start: open, end: open, text: ` implementation: ${implementation},` });
    } else {
      edits.push({ start: open, end: config.getEnd() - 1, text: ` implementation: ${implementation} ` });
    }
  }
  const head =
    helper === 'defineReactComponent'
      ? { start: call.getStart(sf), end: config.getStart(sf), text: 'defineCatalogItem(' }
      : { start: call.expression.getStart(sf), end: call.expression.getEnd(), text: 'defineCatalogItem' };
  let newCall = applyEdits(
    text(call),
    [...edits.filter((e) => e.start >= call.getStart(sf) && e.end <= call.getEnd()), head],
    call.getStart(sf)
  );
  if (helper === 'defineReactComponent') {
    // Drop what followed the config, such as a trailing comma, up to the closing parenthesis.
    newCall = newCall.replace(/\}[\s,]*\)$/, '})');
  }

  // --- Rewrite the statements ---------------------------------------------------------------------
  const fileEdits: Edit[] = [];
  const itemName =
    form === 'esm' && previews.length && !boundName
      ? ['item', 'catalogItem', 'handoffItem', 'handoffCatalogItem'].find((name) => !taken.has(name) && !exportNames.has(name))
      : undefined;
  if (form === 'esm' && previews.length && !boundName && !itemName) manual(call, 'no free name for the item variable');

  const previewText = previews
    .map((p) => (form === 'esm' ? `export const ${p.exportName} = ${p.body};` : `exports.${p.exportName} = ${p.body};`))
    .join('\n\n');

  if (holder === exporter) {
    let replacement: string;
    if (form === 'esm') {
      replacement = itemName ? `const ${itemName} = ${newCall};\n\nexport default ${itemName};` : `export default ${newCall};`;
    } else {
      replacement = `exports.default = ${newCall};`;
    }
    if (previewText) replacement += `\n\n${previewText}`;
    fileEdits.push({ start: holder.getStart(sf), end: holder.getEnd(), text: replacement });
  } else {
    fileEdits.push({ start: call.getStart(sf), end: call.getEnd(), text: newCall });
    let replacement = form === 'cjs' ? `exports.default = ${boundName};` : text(exporter!);
    if (previewText) replacement += `\n\n${previewText}`;
    fileEdits.push({ start: exporter!.getStart(sf), end: exporter!.getEnd(), text: replacement });
  }

  // --- Imports ------------------------------------------------------------------------------------
  const target = `handoff-app/${entryPoint}`;
  const names = usesCsf ? 'defineCatalogItem, fromCSF' : 'defineCatalogItem';
  if (esmImport) {
    const q = quote(esmImport.moduleSpecifier);
    const newImport = `import { ${names} } from ${q}${target}${q};`;
    const clause = esmImport.importClause!;
    const named = clause.namedBindings as TS.NamedImports;
    const kept = named.elements.filter((spec) => !helperByLocal.has(spec.name.text));
    if (!kept.length && !clause.name) {
      fileEdits.push({ start: esmImport.getStart(sf), end: esmImport.getEnd(), text: newImport });
    } else {
      const keptText = kept.length ? `{ ${kept.map(text).join(', ')} }` : '';
      const clauseText = [clause.name ? text(clause.name) : '', keptText].filter(Boolean).join(', ');
      const typeOnly = clause.isTypeOnly ? 'type ' : '';
      fileEdits.push({
        start: esmImport.getStart(sf),
        end: esmImport.getEnd(),
        text: `import ${typeOnly}${clauseText} from ${text(esmImport.moduleSpecifier)};\n${newImport}`,
      });
    }
  } else if (cjsImport) {
    const q = quote(cjsImport.call.arguments[0]);
    const kept = cjsImport.pattern.elements.filter((element) => !(ts.isIdentifier(element.name) && helperByLocal.has(element.name.text)));
    const keyword = cjsImport.statement.declarationList.flags & ts.NodeFlags.Const ? 'const' : 'let';
    const newRequire = `${keyword} { ${names} } = require(${q}${target}${q});`;
    if (!kept.length) {
      fileEdits.push({ start: cjsImport.statement.getStart(sf), end: cjsImport.statement.getEnd(), text: newRequire });
    } else {
      fileEdits.push({
        start: cjsImport.pattern.getStart(sf),
        end: cjsImport.pattern.getEnd(),
        text: `{ ${kept.map(text).join(', ')} }`,
      });
      fileEdits.push({ start: cjsImport.statement.getEnd(), end: cjsImport.statement.getEnd(), text: `\n${newRequire}` });
    }
  }

  const output = applyEdits(source, fileEdits).replace(/\n{3,}/g, '\n\n');
  const idValue = initializerOf(findProp(config, 'id'));
  const previewRenames = Object.fromEntries(previews.filter((p) => p.key !== p.exportName).map((p) => [p.key, p.exportName]));
  return {
    status: 'converted',
    output,
    notes,
    kind: helper === 'definePattern' ? 'pattern' : 'component',
    id: idValue && ts.isStringLiteralLike(idValue) ? idValue.text : undefined,
    previewRenames,
  };
};
