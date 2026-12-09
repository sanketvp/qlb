import { LINUX_PORT_TEST_STAGE } from '../src/linux-stage';

/** Preload (`--require`) for a CLI child at Linux stage `m1`. */
(globalThis as Record<symbol, unknown>)[LINUX_PORT_TEST_STAGE] = 'm1';
