import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { deployPiExtension } from '../src/pi-deploy';

/** A minimal installed release under `home` whose qlb-pi `deploy` publishes into `home`'s Pi agent directory. */
export function piReleaseFixture(home: string): { deploy(dbPath: string, version: number, at: string): void } {
  const appDir = join(home, 'app');
  const release = join(appDir, 'release-fixture');
  const extension = join(release, 'extensions', 'qlb-pi');
  mkdirSync(extension, { recursive: true });
  mkdirSync(join(release, 'src'), { recursive: true });
  writeFileSync(join(release, 'src', 'redact.ts'), 'export const redact = 1;\n');
  writeFileSync(join(release, 'src', 'pi-owner-document.ts'), 'export const ownerDocument = 1;\n');
  symlinkSync('release-fixture', join(appDir, 'current'));
  return {
    deploy(dbPath, version, at) {
      writeFileSync(join(extension, 'index.ts'), `export const version = ${version};\n`);
      deployPiExtension({ home, appDir, dbPath, now: () => Date.parse(`${at} UTC`), bootPoint: null });
    },
  };
}
