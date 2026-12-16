import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createAtlassianClient,
  createJiraClient,
  formatApiError,
  getJiraDeployment,
} from '../../utils/http-client.js';

describe('Jira HTTP client', () => {
  let server: Server;
  let baseURL: string;
  let requests: Array<{ url?: string; authorization?: string }>;

  beforeAll(async () => {
    server = createServer((request, response) => {
      requests.push({ url: request.url, authorization: request.headers.authorization });
      if (request.url === '/redirect') {
        response.writeHead(302, { Location: `${baseURL}/redirect-target` });
        response.end();
      } else if (request.url === '/unauthorized') {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ errorMessages: ['Not authorized'] }));
      } else if (request.url === '/failure') {
        response.writeHead(500, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ message: 'Failure' }));
      } else if (request.url === '/html') {
        response.writeHead(200, { 'Content-Type': 'text/html' });
        response.end('<!doctype html><html><body>Log in</body></html>');
      } else if (request.url === '/xhtml') {
        response.writeHead(200, { 'Content-Type': 'application/xhtml+xml' });
        response.end('<?xml version="1.0"?><html><body>Log in</body></html>');
      } else if (request.url === '/echo-secret') {
        const encoded = Buffer.from('user@example.com:sensitive-test-token').toString('base64');
        response.writeHead(400, { 'Content-Type': 'application/json' });
        response.end(
          JSON.stringify({
            message: `sensitive-test-token ${encoded}`,
            errors: { 'sensitive-test-token': 'sensitive-test-token' },
          })
        );
      } else if (request.url === '/disconnect') {
        request.socket.destroy();
      } else {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ ok: true }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    requests = [];
    vi.stubEnv('ATLASSIAN_BASE_URL', baseURL);
    vi.stubEnv('ATLASSIAN_API_TOKEN', 'sensitive-test-token');
    vi.stubEnv('ATLASSIAN_EMAIL', 'user@example.com');
    vi.stubEnv('JIRA_DEPLOYMENT', '');
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
      vi.stubEnv(name, '');
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    );
  });

  it('defaults to cloud and authenticates Jira and Confluence separately with Basic', async () => {
    expect(getJiraDeployment()).toBe('cloud');
    const jira = createJiraClient();
    const confluence = createAtlassianClient();
    expect(jira).not.toBe(confluence);
    await jira.get('/jira');
    await confluence.get('/confluence');
    const basic = `Basic ${Buffer.from('user@example.com:sensitive-test-token').toString('base64')}`;
    expect(requests.map((request) => request.authorization)).toEqual([basic, basic]);
  });

  it('uses a Bearer PAT for server Jira without an email and blocks Confluence requests', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    vi.stubEnv('ATLASSIAN_EMAIL', '');
    expect(getJiraDeployment()).toBe('server');
    await createJiraClient().get('/jira');
    await expect(createAtlassianClient().get('/confluence')).rejects.toThrow(/email/i);
    expect(requests).toEqual([{ url: '/jira', authorization: 'Bearer sensitive-test-token' }]);
  });

  it('keeps Confluence Basic authentication when server mode has an email', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    await createAtlassianClient().get('/confluence');
    expect(requests[0].authorization).toBe(
      `Basic ${Buffer.from('user@example.com:sensitive-test-token').toString('base64')}`
    );
  });

  it('retains existing Confluence handling of 4xx and HTML responses', async () => {
    const client = createAtlassianClient();
    expect((await client.get('/unauthorized')).status).toBe(401);
    expect((await client.get('/html')).data).toContain('<html>');
  });

  it('requires an email for cloud and rejects unrecognized deployment values', () => {
    vi.stubEnv('ATLASSIAN_EMAIL', '');
    expect(() => createJiraClient()).toThrow(/email|required/i);
    expect(() => createAtlassianClient()).toThrow(/email|required/i);
    vi.stubEnv('JIRA_DEPLOYMENT', 'unsupported');
    expect(() => getJiraDeployment()).toThrow(/JIRA_DEPLOYMENT/);
  });

  it.each([
    'http://localhost:3000/jira',
    'http://LOCALHOST',
    'http://127.0.0.1:8080',
    'http://[::1]:8080',
    'https://jira.example.test',
  ])('accepts a secure or explicit local server URL: %s', (url) => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    vi.stubEnv('ATLASSIAN_BASE_URL', url);
    expect(() => createJiraClient()).not.toThrow();
    expect(() => createAtlassianClient()).not.toThrow();
  });

  it.each([
    'http://jira.example.test',
    'http://localhost.example.test',
    'http://127.0.0.2',
    'http://127.1',
    'http://0x7f000001',
    'http://127.0.0.1.',
    'http://[0:0:0:0:0:0:0:1]',
  ])('rejects a non-explicit plaintext server URL: %s', (url) => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    vi.stubEnv('ATLASSIAN_BASE_URL', url);
    expect(() => createJiraClient()).toThrow(/https/i);
    expect(() => createAtlassianClient()).toThrow(/https/i);
  });

  it('continues to permit remote HTTP URLs in cloud mode', () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'cloud');
    vi.stubEnv('ATLASSIAN_BASE_URL', 'http://cloud.example.test');
    expect(() => createJiraClient()).not.toThrow();
    expect(() => createAtlassianClient()).not.toThrow();
  });

  it.each(['server', 'cloud'])(
    'rejects URL userinfo without exposing credentials in %s mode',
    (deployment) => {
      vi.stubEnv('JIRA_DEPLOYMENT', deployment);
      for (const url of [
        'https://url-user:url-password@jira.example.test',
        'http://url-user:url-password@127.0.0.1:8080',
        'https://url-user@jira.example.test',
        'https://:url-password@jira.example.test',
        'https://@jira.example.test',
      ]) {
        vi.stubEnv('ATLASSIAN_BASE_URL', url);
        for (const createClient of [createJiraClient, createAtlassianClient]) {
          let failure: unknown;
          try {
            createClient();
          } catch (error) {
            failure = error;
          }
          expect(failure).toBeInstanceOf(Error);
          expect(inspect(failure)).not.toContain('url-user');
          expect(inspect(failure)).not.toContain('url-password');
          expect(inspect(failure)).not.toContain('sensitive-test-token');
        }
      }
    }
  );

  it('retains explicit proxy configuration for Jira', () => {
    vi.stubEnv('HTTPS_PROXY', 'http://127.0.0.1:8123');
    const { defaults } = createJiraClient();
    expect(defaults.proxy).toBe(false);
    expect(defaults.httpAgent).toBeDefined();
    expect(defaults.httpsAgent).toBeDefined();
  });

  it.each(['cloud', 'server'])('rejects redirects and errors in %s mode', async (deployment) => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const client = createJiraClient();
    for (const [path, status] of [
      ['/redirect', 302],
      ['/unauthorized', 401],
      ['/failure', 500],
    ] as const) {
      let failure: unknown;
      try {
        await client.get(path);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeDefined();
      expect(failure).toMatchObject({ response: { status } });
      expect(JSON.stringify(failure)).not.toContain('sensitive-test-token');
      expect(JSON.stringify(failure)).not.toContain(
        Buffer.from('user@example.com:sensitive-test-token').toString('base64')
      );
    }
    expect(requests.map((request) => request.url)).toEqual([
      '/redirect',
      '/unauthorized',
      '/failure',
    ]);
  });

  it('rejects HTML login pages instead of treating them as Jira API success', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    await expect(createJiraClient().get('/html')).rejects.toThrow(/html/i);
    await expect(createJiraClient().get('/xhtml')).rejects.toThrow(/html/i);
  });

  it('does not expose credentials through HTTP and network errors', async () => {
    const client = createJiraClient();
    for (const path of ['/echo-secret', '/disconnect']) {
      let failure: unknown;
      try {
        await client.get(path);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeDefined();
      const logged = inspect(failure, { depth: 10 });
      expect(logged).not.toContain('sensitive-test-token');
      expect(logged).not.toContain(
        Buffer.from('user@example.com:sensitive-test-token').toString('base64')
      );
    }
  });

  it('gives server-specific authentication guidance without requiring an email', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    vi.stubEnv('ATLASSIAN_EMAIL', '');
    let failure: unknown;
    try {
      await createJiraClient().get('/unauthorized');
    } catch (error) {
      failure = error;
    }
    expect(formatApiError(failure)).toMatch(/token/i);
    expect(formatApiError(failure)).not.toMatch(/email/i);
  });
});
