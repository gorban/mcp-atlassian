import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AxiosInstance } from 'axios';
import { JiraHandlers } from '../jira/handlers.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('comment compatibility edge cases', () => {
  it('returns comments even when Jira omits an optional total', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    const get = vi.fn().mockResolvedValue({
      status: 200,
      data: { startAt: 0, maxResults: 50, comments: [{ id: '1', body: 'hello' }] },
    });
    const handlers = new JiraHandlers({
      get,
      defaults: { baseURL: 'https://jira.example.test' },
    } as unknown as AxiosInstance);

    const result = await handlers.listJiraComments({ issueKey: 'P-1' });

    expect(result.isError).not.toBe(true);
    const data = JSON.parse((result.content[0] as { text: string }).text);
    expect(data.comments).toEqual([{ id: '1', body: 'hello' }]);
    expect(data.total).toBeUndefined();
    expect(data.isLast).toBeUndefined();
  });

  it('keeps Cloud mention text and line breaks in issue comment previews', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'cloud');
    const get = vi.fn().mockResolvedValue({
      status: 200,
      data: {
        id: '1',
        key: 'P-1',
        fields: {
          comment: {
            startAt: 0,
            maxResults: 1,
            total: 1,
            comments: [
              {
                id: '123',
                body: {
                  type: 'doc',
                  version: 1,
                  content: [
                    {
                      type: 'paragraph',
                      content: [
                        { type: 'text', text: 'Hello' },
                        { type: 'hardBreak' },
                        { type: 'mention', attrs: { id: '123', text: '@Jane' } },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    });
    const handlers = new JiraHandlers({
      get,
      defaults: { baseURL: 'https://jira.example.test' },
    } as unknown as AxiosInstance);

    const result = await handlers.readJiraIssue({ issueKey: 'P-1' });

    expect(result.isError).not.toBe(true);
    const data = JSON.parse((result.content[0] as { text: string }).text);
    expect(data.comments.comments[0].bodyPreview).toBe('Hello\n@Jane');
  });

  it('encodes CRLF text as Cloud ADF line breaks without stray carriage returns', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'cloud');
    const get = vi.fn().mockResolvedValue({ status: 200, data: { id: '123' } });
    const put = vi.fn().mockResolvedValue({ status: 200, data: { id: '123' } });
    const handlers = new JiraHandlers({
      get,
      put,
      defaults: { baseURL: 'https://jira.example.test' },
    } as unknown as AxiosInstance);

    const result = await handlers.updateJiraComment({
      issueKey: 'P-1',
      commentId: '123',
      body: 'one\r\ntwo',
    });

    expect(result.isError).not.toBe(true);
    expect(put).toHaveBeenCalledWith(
      '/rest/api/3/issue/P-1/comment/123',
      expect.objectContaining({
        body: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: 'one' },
                { type: 'hardBreak' },
                { type: 'text', text: 'two' },
              ],
            },
          ],
        },
      })
    );
  });
});
