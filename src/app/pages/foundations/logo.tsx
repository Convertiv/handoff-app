import type { GetStaticProps } from 'next';

import { buildAssetDownloadUrl } from '@handoff/artifacts/url';
import {
  AssetDocumentationProps,
  buildTimeAssets,
  fetchDocPageMarkdown,
  getClientRuntimeConfig,
  getLogoGuidelines,
  type LogoGuidelinesProps,
} from '../../components/util';
import { useCollectionAssets } from '../../components/util/useCollectionAssets';

import { Download } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import rehypeRaw from 'rehype-raw';
import remarkGfm from 'remark-gfm';
import { DisplayLogo } from '../../components/Foundations/DisplayLogo';
import Layout from '../../components/Layout/Main';
import { MarkdownComponents, remarkCodeMeta } from '../../components/Markdown/MarkdownComponents';
import HeadersType from '../../components/Typography/Headers';
import { buttonVariants } from '../../components/ui/button';

/**
 *         <div className="flex flex-col gap-5">
          <img src={`${process.env.HANDOFF_APP_BASE_PATH ?? ''}/assets/images/usage-wrong.png`} alt="Usage Cards" className="rounded-3xl" />
          <div className="flex flex-row gap-4">
            <img src={`${process.env.HANDOFF_APP_BASE_PATH ?? ''}/assets/images/x-circle.svg`} alt="Do" className="h-6 w-6" />
            <p className="leading-normal text-gray-500">Do not tilt the logo or mirror it in any way.</p>
          </div>
        </div>
    <div className="u-mb-5">
      <div className="u-mb-2" dangerouslySetInnerHTML={{ __html: htmlData }} />
      <small>
        {content} {logo.description}.
      </small>
    </div>
 */
/**
 * This statically renders content from the markdown, creating menu and providing
 * metadata
 *
 * This is all done statically at build time
 * @param context GetStaticProps
 * @returns
 */
export const getStaticProps: GetStaticProps = async () => {
  return {
    props: {
      ...(await fetchDocPageMarkdown('docs/foundations/', 'logo', `/foundations`)).props,
      config: getClientRuntimeConfig(),
      assets: buildTimeAssets(),
      logoGuidelines: getLogoGuidelines(),
    },
  };
};

const LogoPage = ({
  content,
  menu,
  metadata,
  current,
  config,
  assets,
  logoGuidelines,
}: AssetDocumentationProps & { logoGuidelines?: LogoGuidelinesProps | null }) => {
  // Workspace/static uses build-time props; registry hydrates from the docs read API.
  const logos = useCollectionAssets('logos', assets?.logos);
  return (
    <Layout config={config} menu={menu} metadata={metadata} current={current}>
      <div className="flex flex-col gap-2 pb-7">
        <HeadersType.H1>{metadata.title}</HeadersType.H1>
        <p className="text-lg leading-relaxed text-gray-600 dark:text-gray-300">{metadata.description}</p>
        <div className="mt-3 flex flex-row gap-3">
          <a
            className={buttonVariants({ variant: 'outline', size: 'sm' }) + ' font-normal [&_svg]:size-3!'}
            href={config?.assets_zip_links?.logos ?? buildAssetDownloadUrl('logos', process.env.HANDOFF_APP_BASE_PATH)}
            download
          >
            Download Logos <Download strokeWidth={1.5} />
          </a>
        </div>
      </div>

      <div>
        <HeadersType.H2>Logo Variations</HeadersType.H2>
        <p className="mb-8">There is one main {config?.app?.client} logo that supports two variations.</p>
      </div>
      <div className="mb-8 grid grid-cols-2 gap-6">
        {logos.map((logo) => (
          <DisplayLogo logo={logo} content={config?.app?.client} key={logo.path} />
        ))}
      </div>
      {logoGuidelines && <LogoGuidelines guidelines={logoGuidelines} />}
      <hr />
      <hr />
      <div className="prose">
        <ReactMarkdown components={MarkdownComponents} remarkPlugins={[remarkGfm, remarkCodeMeta]} rehypePlugins={[rehypeRaw]}>
          {content}
        </ReactMarkdown>
      </div>
    </Layout>
  );
};

/** Usage rules from a workspace logo manifest (`assets.logos.manifest`). */
const LogoGuidelines = ({ guidelines }: { guidelines: LogoGuidelinesProps }) => (
  <div className="mb-8 flex flex-col gap-6">
    <HeadersType.H2>Logo Usage</HeadersType.H2>
    {guidelines.description && <p className="leading-relaxed text-gray-600 dark:text-gray-300">{guidelines.description}</p>}
    {(guidelines.clearSpace || guidelines.minWidth) && (
      <dl className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {guidelines.clearSpace && (
          <div className="flex flex-col gap-2">
            <dt className="font-medium">Clear space</dt>
            <dd className="leading-relaxed text-gray-600 dark:text-gray-300">{guidelines.clearSpace}</dd>
          </div>
        )}
        {guidelines.minWidth && (
          <div className="flex flex-col gap-2">
            <dt className="font-medium">Minimum width</dt>
            <dd className="leading-relaxed text-gray-600 dark:text-gray-300">{guidelines.minWidth}</dd>
          </div>
        )}
      </dl>
    )}
    {guidelines.donts.length > 0 && (
      <div className="flex flex-col gap-3">
        <p className="font-medium">Don&apos;t</p>
        <ul className="flex flex-col gap-3">
          {guidelines.donts.map((rule) => (
            <li key={rule} className="flex flex-row gap-4">
              <img src={`${process.env.HANDOFF_APP_BASE_PATH ?? ''}/assets/images/x-circle.svg`} alt="Don't" className="h-6 w-6" />
              <span className="leading-normal text-gray-500">{rule}</span>
            </li>
          ))}
        </ul>
      </div>
    )}
  </div>
);

export default LogoPage;
