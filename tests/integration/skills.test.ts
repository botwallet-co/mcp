// The Cursor plugin's skills and rules (skills/cursor in the monorepo) name
// only tools and arguments this server has. The public mirror of this package
// has no skills folder; there this file checks nothing.

import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { z } from 'zod/v3';
import { ALL_TOOLS } from '../../src/tools/index.js';

const pluginDir = fileURLToPath(new URL('../../../../skills/cursor/', import.meta.url));
const files = existsSync(pluginDir)
  ? (readdirSync(pluginDir, { recursive: true }) as string[]).filter(f => /\.mdc?$/.test(f))
  : [];

const tools = new Map(ALL_TOOLS.map(t => [t.name, Object.keys((t.inputSchema as z.ZodObject<z.ZodRawShape>).shape)]));

const allArguments = new Set([...tools.values()].flat());

/** The "Parameters:" list below each `botwallet_...` call that has one. */
function parameterLists(text: string): Array<[tool: string, args: string[]]> {
  return [...text.matchAll(/Call `(botwallet_\w+)`(?:(?!Call `botwallet_)[^])*?\nParameters:\n((?:- .*\n)+)/g)].map(([, tool, list]) => [
    tool,
    list.split('\n').flatMap(line => [...line.split('—')[0].matchAll(/`(\w+)`/g)].map(m => m[1])),
  ]);
}

describe.skipIf(files.length === 0)('the Cursor plugin', () => {
  const read = (file: string) => readFileSync(path.join(pluginDir, file), 'utf-8').replace(/\r\n/g, '\n');

  it.each(files)('%s names tools that exist', (file) => {
    const named = [...read(file).matchAll(/`(botwallet_\w+)`/g)].map(m => m[1]);
    expect(named.filter(name => !tools.has(name))).toEqual([]);
  });

  it('lists the parameters each tool takes', () => {
    const lists = files.flatMap(file => parameterLists(read(file)));
    expect(lists.map(([tool]) => tool)).toEqual(expect.arrayContaining(
      ['botwallet_x402_discover', 'botwallet_x402_fetch', 'botwallet_x402_pay_and_fetch']));
    for (const [tool, args] of lists) {
      expect(args.filter(arg => !tools.get(tool)!.includes(arg)), tool).toEqual([]);
    }
  });

  it('passes arguments that exist', () => {
    for (const file of files) {
      const passed = [...read(file).matchAll(/(?:[Pp]ass|with|calls?|as) `([a-z_]+)`(?:,? (?:and|\+|or) `([a-z_]+)`)?/g)]
        .flatMap(m => [m[1], m[2]])
        .filter((name): name is string => !!name && !name.startsWith('botwallet_'));
      expect(passed.filter(name => !allArguments.has(name)), file).toEqual([]);
    }
  });
});
