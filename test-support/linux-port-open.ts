import { LINUX_PORT_TEST_STAGE } from '../src/linux-stage';

/** Preload (`--require`) for a CLI child that a test runs past the Linux stage gate, at its last stage. */
(globalThis as Record<symbol, unknown>)[LINUX_PORT_TEST_STAGE] = 'm2';
