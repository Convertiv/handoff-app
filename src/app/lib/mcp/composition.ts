import { assessArgs, isPlainObject, type CustomPreviewArgs, type CustomPreviewIssue } from '@handoff/custom-previews';
import { readComponentArtifact } from '../docs-api/component-artifact';
import { fail, ok, read } from './result';
import { defineTool, type McpTool } from './tool';

/**
 * Compose and check: an agent proposes a page as an ordered list of approved components with args,
 * and gets back, per block, the args as the component would render them and every issue against the
 * component's contract.
 *
 * Deterministic and read-only. It calls no model, writes nothing and renders nothing, so it is safe to
 * offer on a public registry. The checker is `assessArgs`, the same one that checks saved custom
 * previews, so an agent sees the issues a reader would see.
 */

/** Blocks per call. A page longer than this is a sign of a loop, not a page. */
export const MAX_COMPOSITION_BLOCKS = 50;

/** JSON size of all caller args in one call. */
export const MAX_COMPOSITION_ARGS_BYTES = 256 * 1024;

type CompositionIssueCode = CustomPreviewIssue['code'] | 'unknown-component' | 'unknown-preview';

interface CompositionIssue {
  code: CompositionIssueCode;
  path: string;
  message: string;
}

interface BlockInput {
  component: string;
  preview?: string;
  args?: Record<string, unknown>;
}

interface BlockResult {
  index: number;
  component: string;
  preview?: string;
  ok: boolean;
  issues: CompositionIssue[];
  /** The preview's values, then the caller's args, then defaults for missing required props. */
  args?: CustomPreviewArgs;
}

type ComponentLookup =
  | { found: false }
  | { found: true; contract: Parameters<typeof assessArgs>[0]; previews: Record<string, { values?: CustomPreviewArgs }> };

export const compositionTools: McpTool[] = [
  defineTool<{ blocks: BlockInput[] }>(
    {
      name: 'handoff_check_composition',
      title: 'Check a composition',
      description:
        'Check a page made of existing components before you write it. Pass `blocks` in page order; each ' +
        'names a `component` id from handoff_search_components, optionally a `preview` id from ' +
        'handoff_get_component to start from, and `args` that override it. Returns, per block, `ok`, ' +
        '`issues` (unknown component or preview, missing required prop, unknown prop, wrong type or value) ' +
        'and `args` as the component would render them. Nothing is saved. Fix every issue and check again ' +
        `until \`ok\` is true. Up to ${MAX_COMPOSITION_BLOCKS} blocks per call.`,
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      inputSchema: {
        type: 'object',
        properties: {
          blocks: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_COMPOSITION_BLOCKS,
            items: {
              type: 'object',
              properties: {
                component: { type: 'string', description: 'Component id, as returned by handoff_search_components.' },
                preview: {
                  type: 'string',
                  description: 'Optional preview id from handoff_get_component. Its values are the starting args.',
                },
                args: { type: 'object', description: "Args that override the preview's values, written against `argsSchema`." },
              },
              required: ['component'],
              additionalProperties: false,
            },
          },
        },
        required: ['blocks'],
        additionalProperties: false,
      },
    },
    async ({ blocks }) => {
      if (Buffer.byteLength(JSON.stringify(blocks.map((block) => block.args ?? {})), 'utf8') > MAX_COMPOSITION_ARGS_BYTES) {
        return fail(`The args of all blocks together must stay under ${MAX_COMPOSITION_ARGS_BYTES / 1024} KB.`);
      }
      return read('composition', async (backend) => {
        // Each component is read once, however often the page uses it.
        const lookups = new Map<string, Promise<ComponentLookup>>();
        const lookup = (id: string): Promise<ComponentLookup> => {
          if (!lookups.has(id)) {
            lookups.set(
              id,
              (async (): Promise<ComponentLookup> => {
                const record = await backend.getComponentDetail(id);
                if (!record) return { found: false };
                const artifact = await readComponentArtifact(backend, id);
                return {
                  found: true,
                  contract: artifact?.properties ?? record.properties,
                  previews: (artifact?.previews ?? record.previews ?? {}) as Record<string, { values?: CustomPreviewArgs }>,
                };
              })()
            );
          }
          return lookups.get(id)!;
        };

        const results: BlockResult[] = await Promise.all(
          blocks.map(async ({ component, preview, args }, index): Promise<BlockResult> => {
            const base = { index, component, ...(preview ? { preview } : {}) };
            const found = await lookup(component);
            if (!found.found) {
              return {
                ...base,
                ok: false,
                issues: [
                  {
                    code: 'unknown-component',
                    path: '',
                    message: `There is no component "${component}". Find one with handoff_search_components.`,
                  },
                ],
              };
            }
            let start: CustomPreviewArgs = {};
            if (preview) {
              const values = found.previews[preview]?.values;
              if (!found.previews[preview]) {
                const ids = Object.keys(found.previews);
                return {
                  ...base,
                  ok: false,
                  issues: [
                    {
                      code: 'unknown-preview',
                      path: '',
                      message: `Component "${component}" has no preview "${preview}". ${ids.length ? `Its previews are: ${ids.join(', ')}.` : 'It has no previews.'}`,
                    },
                  ],
                };
              }
              start = isPlainObject(values) ? values : {};
            }
            const assessment = assessArgs(found.contract, { ...start, ...(args ?? {}) });
            return { ...base, ok: assessment.issues.length === 0, issues: assessment.issues, args: assessment.renderArgs };
          })
        );

        const failing = results.filter((block) => !block.ok).length;
        return ok({ ok: failing === 0, blocks: results.length, failing, results });
      });
    }
  ),
];
