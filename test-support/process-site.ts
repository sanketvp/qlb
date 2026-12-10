import { LINUX_PORT_TEST_STAGE, type LinuxPortSite } from '../src/linux-stage';

/** Runs `body` while this process reports `site`'s platform and the stage gate reads `site`'s stage, then restores both. */
export async function withProcessSite<T>(site: LinuxPortSite, body: () => Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const global = globalThis as Record<symbol, unknown>;
  const hadStage = LINUX_PORT_TEST_STAGE in global;
  const stage = global[LINUX_PORT_TEST_STAGE];
  Object.defineProperty(process, 'platform', { ...platform, value: site.platform });
  global[LINUX_PORT_TEST_STAGE] = site.stage;
  try {
    return await body();
  } finally {
    Object.defineProperty(process, 'platform', platform);
    if (hadStage) global[LINUX_PORT_TEST_STAGE] = stage;
    else delete global[LINUX_PORT_TEST_STAGE];
  }
}
