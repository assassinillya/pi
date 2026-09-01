import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

export class BridgeExtensionPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeExtensionPathError';
  }
}

export function resolveBridgeExtensionPaths(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new BridgeExtensionPathError('bridge.extensionPaths must be an array');
  }

  const seen = new Set<string>();
  return value.map((raw, index) => {
    if (typeof raw !== 'string' || !raw.trim()) {
      throw new BridgeExtensionPathError(
        `bridge.extensionPaths[${index}] must be a non-empty string`,
      );
    }
    if (!isAbsolute(raw)) {
      throw new BridgeExtensionPathError(`bridge.extensionPaths[${index}] must be absolute`);
    }

    let canonical: string;
    try {
      canonical = realpathSync(raw);
      if (!statSync(canonical).isFile()) throw new Error('not a file');
      accessSync(canonical, constants.R_OK);
    } catch {
      throw new BridgeExtensionPathError(
        `bridge.extensionPaths[${index}] must reference a readable file`,
      );
    }
    if (seen.has(canonical)) {
      throw new BridgeExtensionPathError(
        `bridge.extensionPaths contains duplicate file ${canonical}`,
      );
    }
    seen.add(canonical);
    return canonical;
  });
}
