import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import { projectRoot } from './helpers.js';

interface PromptSection {
  readonly text?: string;
  readonly text_file?: string;
}

interface ModeEntry {
  readonly prompts?: {
    readonly instructions?: string;
    readonly instructions_file?: string;
    readonly core?: PromptSection;
    readonly execution_policy?: PromptSection;
    readonly roles?: Readonly<Record<string, readonly PromptSection[]>>;
  };
  readonly plugins?: Readonly<Record<string, { readonly entry?: string }>>;
}

interface Manifest {
  readonly bundle?: Readonly<Record<string, unknown>>;
  readonly modes: Readonly<Record<string, ModeEntry>>;
}

const manifestPath = path.join(projectRoot, 'mode.toml');
const bundleRoot = path.resolve(projectRoot);
const manifestText = readFileSync(manifestPath, 'utf8');
const manifest = parse(manifestText) as unknown as Manifest;
const packageJson = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8')) as { version: string };

const expectedPrompts: Readonly<Record<string, readonly string[]>> = {
  'wiki-build@1': [
    'prompts/wiki-build/instructions.md',
    'prompts/wiki-build/main.md',
    'prompts/wiki-build/worker.md',
  ],
  'wiki-verify@1': ['prompts/wiki-verify/instructions.md'],
  'wiki-query@1': ['prompts/wiki-query/instructions.md'],
  'wiki-dream@1': ['prompts/wiki-dream/instructions.md'],
};

const anchors: Readonly<Record<string, RegExp>> = {
  'prompts/wiki-build/instructions.md': /Compile a domain-neutral Wiki/,
  'prompts/wiki-build/main.md': /wiki_prepare_batches/,
  'prompts/wiki-build/worker.md': /wiki_stage_entry/,
  'prompts/wiki-verify/instructions.md': /wiki_trace/,
  'prompts/wiki-query/instructions.md': /wiki_search/,
  'prompts/wiki-dream/instructions.md': /wiki_dream_checkpoint/,
};

const maxPromptBytes = 16 * 1024;

function normalize(reference: string) {
  return reference.replace(/^\.\//, '').replace(/\\/g, '/');
}

function insideBundle(filename: string) {
  const relative = path.relative(bundleRoot, filename);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function resolvePrompt(reference: string) {
  const parts = reference.split(/[\\/]/);
  expect(parts, reference).not.toContain('..');
  expect(path.posix.isAbsolute(reference), reference).toBe(false);
  expect(path.win32.isAbsolute(reference), reference).toBe(false);
  expect(path.extname(reference).toLowerCase(), reference).toBe('.md');
  const filename = path.resolve(path.dirname(manifestPath), ...parts);
  expect(insideBundle(filename), reference).toBe(true);
  expect(existsSync(filename), reference).toBe(true);
  return filename;
}

function referencedPrompts(mode: ModeEntry) {
  const prompts = mode.prompts;
  expect(prompts).toBeDefined();
  if (!prompts) return [];
  expect(prompts.instructions).toBeUndefined();
  expect(prompts.core).toBeUndefined();
  expect(prompts.execution_policy).toBeUndefined();
  expect(prompts.instructions_file).toBeTypeOf('string');
  const references = [prompts.instructions_file as string];
  for (const sections of Object.values(prompts.roles ?? {})) {
    for (const section of sections) {
      expect(section.text).toBeUndefined();
      expect(section.text_file).toBeTypeOf('string');
      references.push(section.text_file as string);
    }
  }
  return references;
}

describe('Mode Bundle v1 manifest', () => {
  it('declares the bundle metadata for the published version', () => {
    expect(manifest.bundle).toEqual({
      schema_version: 1,
      name: 'knowledge-wiki',
      version: '0.1.0',
      min_saturn_version: '0.1.3-dev.10',
      license: 'AGPL-3.0-only',
      homepage: 'https://github.com/Saturn-Universe/knowledge-wiki',
      description: 'Compile, verify, query, and maintain a source-backed local Knowledge Wiki.',
    });
    expect(Object.keys(manifest.modes)).toEqual([
      'wiki-build@1',
      'wiki-verify@1',
      'wiki-query@1',
      'wiki-dream@1',
    ]);
  });

  it('keeps every prompt outside the manifest and references each file once', () => {
    const referenced = new Set<string>();
    for (const [ref, mode] of Object.entries(manifest.modes)) {
      const files = referencedPrompts(mode);
      expect(files.map(normalize).sort()).toEqual(expectedPrompts[ref]);
      for (const file of files) {
        referenced.add(normalize(file));
        resolvePrompt(file);
      }
    }
    const onDisk = readdirSync(path.join(projectRoot, 'prompts'), { recursive: true, encoding: 'utf8' })
      .filter(file => file.endsWith('.md'))
      .map(file => `prompts/${file.replace(/\\/g, '/')}`)
      .sort();
    expect([...referenced].sort()).toEqual(onDisk);
  });

  it('ships UTF-8 Markdown prompt bodies without inline copies', () => {
    for (const [reference, anchor] of Object.entries(anchors)) {
      const content = readFileSync(resolvePrompt(reference), 'utf8');
      expect(Buffer.byteLength(content, 'utf8'), reference).toBeLessThanOrEqual(maxPromptBytes);
      expect(content, reference).not.toContain('\0');
      expect(content, reference).not.toContain('\r');
      expect(content.trim().length, reference).toBeGreaterThan(0);
      expect(content, reference).toMatch(anchor);
    }
    expect(manifestText).not.toContain('\r');
    expect(manifestText).not.toMatch(/^\s*(instructions|text)\s*=\s*"""$/m);
  });

  it('keeps the package, bundle and plugin descriptor versions aligned', async () => {
    const descriptor = (await import(pathToFileURL(path.join(projectRoot, 'plugin', 'index.mjs')).href)) as unknown as {
      default: { id: string; version: string; kind: string; apiVersion: number };
    };
    expect(packageJson.version).toBe('0.1.0');
    expect(manifest.bundle?.version).toBe('0.1.0');
    expect(descriptor.default.id).toBe('knowledge-wiki');
    expect(descriptor.default.version).toBe('0.1.0');
    expect(descriptor.default.kind).toBe('saturn-registrar');
    expect(descriptor.default.apiVersion).toBe(1);
    expect(readFileSync(path.join(projectRoot, 'README.md'), 'utf8').split(/\r?\n/).find(line => line.startsWith('# '))).toBe(
      '# Saturn Knowledge Wiki 0.1.0',
    );
  });

  it('ships a built plugin entry the installer can resolve', () => {
    const entry = path.join(projectRoot, 'plugin', 'index.mjs');
    expect(existsSync(entry)).toBe(true);
    expect(Buffer.byteLength(readFileSync(entry), 'utf8')).toBeGreaterThan(0);
    for (const mode of Object.values(manifest.modes)) {
      for (const plugin of Object.values(mode.plugins ?? {})) {
        if (!plugin.entry) continue;
        const target = path.resolve(projectRoot, plugin.entry);
        expect(insideBundle(target)).toBe(true);
        expect(existsSync(target)).toBe(true);
      }
    }
  });

  it('enforces LF line endings for bundle sources', () => {
    const attributes = readFileSync(path.join(projectRoot, '.gitattributes'), 'utf8');
    for (const extension of ['.toml', '.md', '.mjs', '.ts', '.sh']) {
      expect(attributes).toMatch(new RegExp(`\\*\\${extension}\\s+text\\s+eol=lf`));
    }
  });
});
