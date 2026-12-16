import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('Git installation', () => {
  it('builds the declared MCP executable during npm prepare', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    );

    expect(manifest.bin['mcp-atlassian']).toBe('./dist/index.js');
    expect(manifest.scripts.prepare).toBe('npm run build');
  });

  it('installs the HTML sanitizer dependency at runtime', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
    );

    expect(manifest.dependencies.jsdom).toBeDefined();
    expect(manifest.devDependencies.jsdom).toBeUndefined();
  });
});
