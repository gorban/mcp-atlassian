import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { JiraHandlers } from '../jira/handlers.js';
import { createJiraClient } from '../utils/http-client.js';

let server: Server;
let baseURL: string;
let requests: Array<{ method?: string; url?: string; body: string }> = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
    });
    request.on('end', () => {
      requests.push({ method: request.method, url: request.url, body });
      response.setHeader('content-type', 'application/json');
      if (request.url?.includes('/comment/403')) {
        response.writeHead(403);
        response.end(JSON.stringify({ errorMessages: ['Not permitted'] }));
      } else if (request.method === 'PUT' && request.url?.includes('/comment/400')) {
        response.writeHead(400);
        response.end(JSON.stringify({ errorMessages: ['Visibility inherited from parent'] }));
      } else if (request.method === 'PUT') {
        response.end(
          JSON.stringify({
            id: '12',
            ...JSON.parse(body),
            visibility: { type: 'role', value: 'Private' },
          })
        );
      } else if (request.url?.includes('/comment?')) {
        response.end(
          JSON.stringify({
            startAt: 2,
            maxResults: 1,
            total: 4,
            comments: [{ id: '12', body: 'full' }],
          })
        );
      } else {
        response.end(
          JSON.stringify({
            id: request.url?.endsWith('/400') ? '400' : '12',
            body: 'full',
            visibility: { type: 'role', value: 'Private' },
          })
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  vi.unstubAllEnvs();
  requests = [];
});
afterAll(
  () =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve()))
    )
);

describe.each([
  ['server', '2'],
  ['cloud', '3'],
])('Jira %s HTTP comment contract', (deployment, version) => {
  it('sends native offset queries and preserves fetched restrictions, surfacing rejected responses', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    vi.stubEnv('ATLASSIAN_BASE_URL', baseURL);
    vi.stubEnv('ATLASSIAN_EMAIL', 'user@example.com');
    vi.stubEnv('ATLASSIAN_API_TOKEN', 'test-token');
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'])
      vi.stubEnv(name, '');
    const handlers = new JiraHandlers(createJiraClient());
    const list = await handlers.listJiraComments({ issueKey: 'P-1', startAt: 2, maxResults: 1 });
    const read = await handlers.readJiraComment({ issueKey: 'P-1', commentId: '12' });
    const update = await handlers.updateJiraComment({
      issueKey: 'P-1',
      commentId: '12',
      body: 'hello\nworld',
    });
    const forbiddenRead = await handlers.readJiraComment({ issueKey: 'P-1', commentId: '403' });
    const forbiddenUpdate = await handlers.updateJiraComment({
      issueKey: 'P-1',
      commentId: '403',
      body: 'x',
    });
    const inheritedUpdate = await handlers.updateJiraComment({
      issueKey: 'P-1',
      commentId: '400',
      body: 'x',
    });
    expect(list.isError).not.toBe(true);
    expect(read.isError).not.toBe(true);
    expect(update.isError).not.toBe(true);
    expect(forbiddenRead.isError).toBe(true);
    expect(forbiddenUpdate.isError).toBe(true);
    expect(inheritedUpdate.isError).toBe(true);
    expect((forbiddenUpdate.content[0] as { text: string }).text).toMatch(/forbidden|permission/i);
    expect(requests[0]).toMatchObject({
      method: 'GET',
      url: `/rest/api/${version}/issue/P-1/comment?startAt=2&maxResults=1`,
    });
    expect(requests[1]).toMatchObject({
      method: 'GET',
      url: `/rest/api/${version}/issue/P-1/comment/12`,
    });
    expect(requests[2]).toMatchObject({
      method: 'GET',
      url: `/rest/api/${version}/issue/P-1/comment/12`,
    });
    expect(requests[3]).toMatchObject({
      method: 'PUT',
      url: `/rest/api/${version}/issue/P-1/comment/12`,
    });
    const payload = JSON.parse(requests[3].body);
    expect(payload.visibility).toEqual({ type: 'role', value: 'Private' });
    expect(Object.keys(payload)).toEqual(['body', 'visibility']);
    if (deployment === 'server') {
      expect(payload.body).toBe('hello\nworld');
    } else {
      expect(payload.body).toEqual({
        type: 'doc',
        version: 1,
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'hello' },
              { type: 'hardBreak' },
              { type: 'text', text: 'world' },
            ],
          },
        ],
      });
    }
    const updated = JSON.parse((update.content[0] as { text: string }).text);
    expect(updated.visibility).toEqual({ type: 'role', value: 'Private' });
    expect((inheritedUpdate.content[0] as { text: string }).text).toContain(
      'Visibility inherited from parent'
    );
    expect(
      requests.filter(
        (request) => request.url?.includes('/comment/400') && request.method === 'PUT'
      )
    ).toHaveLength(1);
    expect(
      requests.filter(
        (request) => request.url?.includes('/comment/403') && request.method === 'PUT'
      )
    ).toHaveLength(0);
  });
});
