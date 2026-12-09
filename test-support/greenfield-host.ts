import { GREENFIELD_TEST_HOST } from '../src/greenfield';
import { FakeHost } from './greenfield-fixtures';

/** Preload (`--require`) for a CLI child: `lifecycle init-greenfield` reads the fake host under `QLB_TEST_GREENFIELD_ROOT`. */
const root = process.env.QLB_TEST_GREENFIELD_ROOT;
if (root === undefined || root === '') throw new Error('greenfield-host preload: QLB_TEST_GREENFIELD_ROOT is not set');
// The test built this host; `null` leaves its machine id alone.
(globalThis as Record<symbol, unknown>)[GREENFIELD_TEST_HOST] = new FakeHost(root, null).deps();
