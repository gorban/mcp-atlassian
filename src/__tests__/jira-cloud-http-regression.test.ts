import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JiraHandlers } from '../jira/handlers.js';
import { createJiraClient } from '../utils/http-client.js';

describe('Jira Cloud HTTP compatibility', () => {
  let server: Server;
  let baseURL: string;

  beforeAll(async () => {
    server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url?.includes('unbounded')) {
        response.writeHead(400);
        response.end(JSON.stringify({ errorMessages: ['Unbounded query'] }));
      } else if (request.url?.startsWith('/rest/api/3/user')) {
        response.writeHead(401);
        response.end(JSON.stringify({ errorMessages: ['Unauthorized'] }));
      } else if (request.url?.startsWith('/rest/api/3/search/jql')) {
        response.end(
          JSON.stringify({ issues: [{ id: '1', key: 'P-1', fields: {} }], isLast: true })
        );
      } else {
        response.writeHead(403);
        response.end(JSON.stringify({ errorMessages: ['Count unavailable'] }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    vi.stubEnv('ATLASSIAN_BASE_URL', baseURL);
    vi.stubEnv('ATLASSIAN_EMAIL', 'user@example.com');
    vi.stubEnv('ATLASSIAN_API_TOKEN', 'test-token');
    vi.stubEnv('JIRA_DEPLOYMENT', 'cloud');
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
      vi.stubEnv(name, '');
    }
  });

  afterEach(() => vi.unstubAllEnvs());
  afterAll(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      )
  );

  it('returns search results when the optional approximate count is forbidden', async () => {
    const handlers = new JiraHandlers(createJiraClient());

    const result = await handlers.searchJiraIssues({ jql: 'project = P' });

    expect(result.isError).not.toBe(true);
    const data = JSON.parse((result.content[0] as { text: string }).text);
    expect(data.totalResults).toBe(1);
    expect(data.issues[0].key).toBe('P-1');
  });

  it('retains the bounded JQL guidance when search returns a 400', async () => {
    const handlers = new JiraHandlers(createJiraClient());

    const result = await handlers.searchJiraIssues({ jql: 'unbounded' });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('bounded JQL');
  });

  it('reports authentication failure instead of claiming a Cloud user was not found', async () => {
    const handlers = new JiraHandlers(createJiraClient());

    const result = await handlers.getJiraUser({ accountId: 'test-account-123' });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('Authentication failed');
  });
});
