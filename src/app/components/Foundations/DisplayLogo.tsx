import React from 'react';
import type { DisplayableAsset } from '../util/useCollectionAssets';

/** Map a manifest `background` (`light`, `dark`, or a CSS color) to a tile color. */
const tileBackground = (background?: string): string | undefined => {
  if (!background) return undefined;
  const value = background.trim().toLowerCase();
  if (value === 'light') return '#ffffff';
  if (value === 'dark') return '#111827';
  return background;
};

export const DisplayLogo: React.FC<{ logo: DisplayableAsset; content?: string; correct?: boolean }> = ({ logo, content }) => {
  // Workspace/static ships the SVG body inline in tokens.json (`data`), so render it directly and
  // avoid depending on the fetch-only `/api/assets/logos/*` files that a static host won't have.
  // Registry has no inline body, so it falls back to the individual asset content URL (`src`).
  const src = logo.src ?? `${process.env.HANDOFF_APP_BASE_PATH ?? ''}/api/assets/logos/${logo.path}`;
  const background = tileBackground(logo.background);
  const tile = background ? 'flex items-center justify-center rounded-3xl border border-gray-100 p-10 dark:border-gray-800' : 'rounded-3xl';
  return (
    <div className="flex flex-col gap-5">
      {logo.data ? (
        <div className={tile} style={background ? { background } : undefined} dangerouslySetInnerHTML={{ __html: logo.data }} />
      ) : (
        <img src={src} alt={logo.name} className={tile} style={background ? { background } : undefined} />
      )}
      <div className="flex flex-row gap-4">
        <img src={`${process.env.HANDOFF_APP_BASE_PATH ?? ''}/assets/images/check-circle.svg`} alt="Do" className="h-6 w-6" />
        {logo.background ? (
          // A workspace manifest variant: name it, since a set can have several brands and backgrounds.
          <p className="leading-normal text-gray-500">
            <span className="font-medium text-gray-700 dark:text-gray-200">{logo.name}.</span> {logo.description}
          </p>
        ) : (
          <p className="leading-normal text-gray-500">
            {content} {logo.description}.
          </p>
        )}
      </div>
    </div>
  );
};
