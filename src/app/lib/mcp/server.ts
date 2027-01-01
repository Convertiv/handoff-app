import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { getServerRuntimeConfig } from '../docs-api/runtime-config';
import { createScreenMcpTools } from '../screens/mcp';
import { componentTools } from './components';
import { customPreviewTools } from './custom-previews';
import { pageTools } from './pages';
import { fail } from './result';
import { tokenTools } from './tokens';
import type { McpPrincipal, McpTool } from './tool';

/**
 * The Handoff MCP server: read access to the design system's components, tokens and pages, and, in
 * registry mode, saving custom previews of components.
 *
 * Every tool reads through `resolveDocsBackend`, the same mode-aware backing the `/api/docs/*` routes
 * use, so workspace and registry deployments answer identically.
 *
 * Results are projections rather than raw records. The docs read API returns records verbatim because
 * the browser app needs every field. An MCP client pays for each field in context, so each domain
 * module narrows its records: build config, validation state, absolute paths and Figma sync ids are
 * dropped, and the rest is reshaped into the flatter arrays an agent can act on.
 *
 * A fresh server is built per request because the transport is stateless; nothing here holds state
 * between calls.
 */

/** The `handoff-app` version that built this app. Clients see it in `initialize` and in the server card. */
export const MCP_SERVER_VERSION = process.env.HANDOFF_APP_VERSION ?? '';

const tools = [...componentTools, ...customPreviewTools, ...tokenTools, ...pageTools];

/** Compiled once per process, not per request. */
const validator = new AjvJsonSchemaValidator();
const toolsByName = new Map(
  tools.map((tool) => [tool.definition.name, { ...tool, validate: validator.getValidator(tool.definition.inputSchema) }])
);

const isOffered = (tool: McpTool): boolean => !tool.registryOnly || getServerRuntimeConfig().mode === 'registry';

/** An anonymous caller gets the tools that declare themselves read-only, and nothing else. */
const isReadOnly = (tool: McpTool): boolean => tool.definition.annotations?.readOnlyHint === true;

type ValidatedTool = McpTool & { validate: ReturnType<AjvJsonSchemaValidator['getValidator']> };

/** Screen tools are rebuilt per session, with stores bound to its caller, so their compiled schemas are cached by content. */
const screenValidators = new Map<string, ValidatedTool['validate']>();
const withValidator = (tool: McpTool): ValidatedTool => {
  const key = JSON.stringify(tool.definition.inputSchema);
  if (!screenValidators.has(key)) screenValidators.set(key, validator.getValidator(tool.definition.inputSchema));
  return { ...tool, validate: screenValidators.get(key)! };
};

/**
 * @param screenId - The screen of the assistant's page context. Its `screen`-scoped tools are listed
 * only then; external MCP clients pass none and see global screen tools only.
 * @param anonymous - The caller presented no credential (a public registry). It is offered read-only
 * built-in tools and no screen tools, and a call to anything else is answered as not found.
 */
export const createMcpServer = ({
  principal,
  screenId,
  anonymous = false,
}: {
  principal: McpPrincipal;
  screenId?: string;
  anonymous?: boolean;
}): Server => {
  const offered = (tool: McpTool): boolean => isOffered(tool) && (!anonymous || isReadOnly(tool));
  let screenTools: Promise<Map<string, ValidatedTool>> | null = null;
  const loadScreenTools = (): Promise<Map<string, ValidatedTool>> =>
    anonymous
      ? Promise.resolve(new Map<string, ValidatedTool>())
      : (screenTools ??= createScreenMcpTools({ principal, screenId, isRegistry: getServerRuntimeConfig().mode === 'registry' })
          .then((list) => new Map(list.map((tool) => [tool.definition.name, withValidator(tool)])))
          .catch((error) => {
            // Docs tools keep working when a screen's tools cannot load.
            console.error('Screen tools could not be loaded.', error);
            return new Map<string, ValidatedTool>();
          }));

  const server = new Server(
    { name: 'handoff', version: MCP_SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        "This server holds the project's design system: components, design tokens and documentation " +
        'pages. Use it before you write UI code. (1) Start with handoff_search_components; with no ' +
        'arguments it lists every component. Read a candidate with handoff_get_component for its props, ' +
        '`argsSchema`, previews and shouldDo / shouldNotDo guidance, and with handoff_get_component_source ' +
        'for how to import it. (2) Take colors, typography and spacing from handoff_get_tokens. Do not ' +
        'invent values. (3) Compose only from catalog components. If none fits, say so; do not write a ' +
        'lookalike. (4) Read guidelines with handoff_search_pages and handoff_get_page. (5) Before you ' +
        'hand off, check each component you used against its `argsSchema` and guidance, and name the ' +
        'components you used. Where custom preview tools are listed, save a new state of a component ' +
        'with handoff_create_custom_preview, writing its args against `argsSchema`. Tools named after a ' +
        "screen read and change that screen's data; prefer them when the question is about what the " +
        'reader has open on the screen.',
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [...tools.filter(offered), ...(await loadScreenTools()).values()].map((tool) => tool.definition),
  }));

  // Unknown tools and invalid arguments are tool errors, so the agent can read them and retry.
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const builtIn = toolsByName.get(params.name);
    const tool = builtIn && offered(builtIn) ? builtIn : (await loadScreenTools()).get(params.name);
    if (!tool) {
      return fail(`Tool "${params.name}" was not found.`);
    }
    const args = tool.validate(params.arguments ?? {});
    if (!args.valid) {
      return fail(`Invalid arguments for tool "${params.name}": ${args.errorMessage}.`);
    }
    return tool.run(args.data, { principal });
  });

  return server;
};
