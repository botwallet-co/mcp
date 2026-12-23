// Where the wallet files are. The CLI (packages/cli-go/config) is the
// reference for this layout.

import * as os from 'node:os';
import * as path from 'node:path';

export function configDir(): string {
  return path.join(os.homedir(), '.botwallet');
}

export function configPath(): string {
  return path.join(configDir(), 'config.json');
}

export function seedsDir(): string {
  return path.join(configDir(), 'seeds');
}
