import { accessSync, constants, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BridgeExtensionPathError,
  resolveBridgeExtensionPaths,
} from '../bridge-extension-paths.js';

describe('resolveBridgeExtensionPaths', () => {
  let root: string;
  let extension: string;

  beforeEach(() => {
    root = join(tmpdir(), `pi-channels-extension-paths-${process.pid}-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    extension = join(root, 'workflow-extension.js');
    writeFileSync(extension, 'export default () => {}\n');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('returns canonical readable absolute files in configuration order', () => {
    const second = join(root, 'provider-extension.js');
    writeFileSync(second, 'export default () => {}\n');
    const resolved = resolveBridgeExtensionPaths([extension, second]);
    expect(resolved).toEqual([realpathSync(extension), realpathSync(second)]);
    for (const path of resolved) accessSync(path, constants.R_OK);
  });

  it.each<[string, () => unknown]>([
    ['non-array', () => 'extension.js'],
    ['relative', () => ['./extension.js']],
    ['missing', () => [join(root, 'missing.js')]],
    ['directory', () => [root]],
    ['duplicate', () => [extension, extension]],
  ])('rejects %s configuration', (_name, value) => {
    expect(() => resolveBridgeExtensionPaths(value())).toThrow(BridgeExtensionPathError);
  });
});
