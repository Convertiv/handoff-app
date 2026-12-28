let activeRuns = 0;
let originalNodeEnv: string | undefined;

/**
 * Restores `NODE_ENV` after a Vite build. Vite sets it to `production` when it is unset, which would
 * change how Next.js runs later in the same process. When builds overlap, the value is saved when the
 * first one starts and restored when the last one ends.
 */
export const withPreservedNodeEnv = async <T>(run: () => Promise<T>): Promise<T> => {
  if (activeRuns === 0) originalNodeEnv = process.env.NODE_ENV;
  activeRuns += 1;
  try {
    return await run();
  } finally {
    activeRuns -= 1;
    if (activeRuns === 0) {
      const env = process.env as Record<string, string | undefined>;
      if (originalNodeEnv === undefined) delete env.NODE_ENV;
      else env.NODE_ENV = originalNodeEnv;
    }
  }
};
