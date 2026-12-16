import { afterEach, describe, expect, it, vi } from 'vitest';
import { AxiosError, type AxiosInstance } from 'axios';
import { JiraHandlers } from '../jira/handlers.js';
import { jiraTools } from '../jira/tools.js';
import type { AdfDocument } from '../types/index.js';

function fixture() {
  const get = vi.fn();
  const put = vi.fn();
  const client = { get, put, defaults: { baseURL: 'https://jira.example.test/jira' } };
  return { get, put, handlers: new JiraHandlers(client as unknown as AxiosInstance) };
}

function data(result: { content: unknown[] }) {
  return JSON.parse((result.content[0] as { text: string }).text);
}

const adf: AdfDocument = {
  type: 'doc',
  version: 1,
  content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Bold', marks: [{ type: 'strong' }] }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Second paragraph' }] },
  ],
};

afterEach(() => vi.unstubAllEnvs());

describe.each([
  ['server', '2'],
  ['cloud', '3'],
])('Jira %s comments', (deployment, version) => {
  it('lists a real offset page with full bodies and returned pagination', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, handlers } = fixture();
    const body = deployment === 'server' ? 'line one\nline two' : adf;
    const comments = [
      {
        id: '123',
        body,
        author: { displayName: 'Jane' },
        visibility: { type: 'role', value: 'R' },
      },
    ];
    get.mockResolvedValue({
      status: 200,
      data: { startAt: 10, maxResults: 1, total: 25, comments },
    });
    const result = await handlers.listJiraComments({ issueKey: 'P-1', startAt: 10, maxResults: 1 });
    expect(get).toHaveBeenCalledWith(`/rest/api/${version}/issue/P-1/comment`, {
      params: { startAt: 10, maxResults: 1 },
    });
    expect(data(result)).toMatchObject({
      startAt: 10,
      maxResults: 1,
      total: 25,
      comments,
      isLast: false,
      nextStartAt: 11,
    });
  });

  it('reads one comment without losing its body or visibility', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, handlers } = fixture();
    const comment = {
      id: '123',
      body: deployment === 'server' ? 'line\nline' : adf,
      visibility: { type: 'group', value: 'private' },
    };
    get.mockResolvedValue({ data: comment });
    const result = await handlers.readJiraComment({ issueKey: 'P-1', commentId: '123' });
    expect(get).toHaveBeenCalledWith(`/rest/api/${version}/issue/P-1/comment/123`);
    expect(data(result)).toEqual(comment);
  });

  it('updates a public comment after reading it, preserving whitespace', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { put, get, handlers } = fixture();
    const input = '  line one\nline two  ';
    const expectedBody =
      deployment === 'server'
        ? input
        : {
            type: 'doc',
            version: 1,
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: '  line one' },
                  { type: 'hardBreak' },
                  { type: 'text', text: 'line two  ' },
                ],
              },
            ],
          };
    get.mockResolvedValue({ status: 200, data: { id: '123' } });
    put.mockResolvedValue({ status: 200, data: { id: '123', body: expectedBody } });
    const result = await handlers.updateJiraComment({
      issueKey: 'P-1',
      commentId: '123',
      body: input,
    });
    expect(put).toHaveBeenCalledWith(`/rest/api/${version}/issue/P-1/comment/123`, {
      body: expectedBody,
    });
    expect(get).toHaveBeenCalledWith(`/rest/api/${version}/issue/P-1/comment/123`);
    expect(get.mock.invocationCallOrder[0]).toBeLessThan(put.mock.invocationCallOrder[0]);
    expect(data(result)).toEqual({ id: '123', body: expectedBody });
  });

  it('rejects invalid keys, IDs, pagination, and empty bodies without requests', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, put, handlers } = fixture();
    for (const issueKey of [
      'P-1/../secret',
      'P-1?x=y',
      'P-1\n',
      'p-1',
      'P-',
      '',
      'A'.repeat(256) + '-1',
    ]) {
      expect((await handlers.listJiraComments({ issueKey })).isError).toBe(true);
      expect((await handlers.readJiraComment({ issueKey, commentId: '1' })).isError).toBe(true);
      expect(
        (await handlers.updateJiraComment({ issueKey, commentId: '1', body: 'x' })).isError
      ).toBe(true);
    }
    for (const commentId of [
      '',
      '-1',
      '1/2',
      '1?x=y',
      '1.0',
      'NaN',
      ' 1',
      '1\n',
      '9'.repeat(256),
      1 as never,
      null as never,
    ]) {
      expect((await handlers.readJiraComment({ issueKey: 'P-1', commentId })).isError).toBe(true);
      expect(
        (await handlers.updateJiraComment({ issueKey: 'P-1', commentId, body: 'x' })).isError
      ).toBe(true);
    }
    for (const page of [
      { startAt: -1 },
      { startAt: 1.5 },
      { startAt: Number.MAX_SAFE_INTEGER + 1 },
      { maxResults: 0 },
      { maxResults: 101 },
    ]) {
      expect((await handlers.listJiraComments({ issueKey: 'P-1', ...page })).isError).toBe(true);
    }
    expect(
      (await handlers.updateJiraComment({ issueKey: 'P-1', commentId: '1', body: '' })).isError
    ).toBe(true);
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it('surfaces resolved and thrown permission errors for every operation', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, put, handlers } = fixture();
    const forbidden = { status: 403, data: { errorMessages: ['No permission'] } };
    get.mockResolvedValueOnce(forbidden);
    expect((await handlers.listJiraComments({ issueKey: 'P-1' })).isError).toBe(true);
    get.mockResolvedValueOnce(forbidden);
    expect((await handlers.readJiraComment({ issueKey: 'P-1', commentId: '1' })).isError).toBe(
      true
    );
    get.mockResolvedValueOnce({ status: 200, data: { id: '1' } });
    put.mockResolvedValueOnce(forbidden);
    expect(
      (await handlers.updateJiraComment({ issueKey: 'P-1', commentId: '1', body: 'x' })).isError
    ).toBe(true);
    const thrown = new AxiosError('forbidden', 'ERR_BAD_REQUEST', undefined, undefined, {
      status: 403,
      statusText: '',
      data: {},
      headers: {},
      config: {} as never,
    });
    get.mockRejectedValue(thrown);
    put.mockRejectedValue(thrown);
    for (const result of [
      await handlers.listJiraComments({ issueKey: 'P-1' }),
      await handlers.readJiraComment({ issueKey: 'P-1', commentId: '1' }),
      await handlers.updateJiraComment({ issueKey: 'P-1', commentId: '1', body: 'x' }),
    ]) {
      expect(result.isError).toBe(true);
      expect((result.content[0] as { text: string }).text).toMatch(/forbidden|permission/i);
    }
  });

  it('never invents successful pagination from malformed comment pages', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, handlers } = fixture();
    for (const response of [
      { startAt: 0, maxResults: 50, total: 5, comments: null },
      { startAt: 0, maxResults: 50, total: '5', comments: [] },
      { startAt: 0, maxResults: 50, total: -1, comments: [] },
      { startAt: 1, maxResults: 50, total: 5, comments: [] },
    ]) {
      get.mockResolvedValueOnce({ data: response });
      expect((await handlers.listJiraComments({ issueKey: 'P-1' })).isError).toBe(true);
    }
  });

  it('returns an unknown total and a candidate next offset without assuming a last page', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, handlers } = fixture();
    for (const total of [undefined, null]) {
      get.mockResolvedValueOnce({
        data: { startAt: 2, maxResults: 2, total, comments: [{ id: '3' }] },
      });
      expect(
        data(await handlers.listJiraComments({ issueKey: 'P-1', startAt: 2, maxResults: 2 }))
      ).toEqual({
        startAt: 2,
        maxResults: 2,
        nextStartAt: 3,
        comments: [{ id: '3' }],
      });
    }
    get.mockResolvedValueOnce({ data: { startAt: 3, maxResults: 2, comments: [] } });
    expect(
      data(await handlers.listJiraComments({ issueKey: 'P-1', startAt: 3, maxResults: 2 }))
    ).toEqual({
      startAt: 3,
      maxResults: 2,
      comments: [],
    });
  });

  it('does not infer standalone pagination from an embedded page without a total', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, handlers } = fixture();
    get.mockResolvedValue({
      data: {
        id: '1',
        key: 'P-1',
        fields: {
          comment: {
            startAt: 4,
            maxResults: 2,
            comments: [{ id: '5', body: 'hello' }],
          },
        },
      },
    });
    const comments = data(await handlers.readJiraIssue({ issueKey: 'P-1' })).comments;
    expect(comments).toMatchObject({ startAt: 4, returnedCount: 1 });
    expect(comments).not.toHaveProperty('total');
    expect(comments).not.toHaveProperty('isLast');
    expect(comments).not.toHaveProperty('nextStartAt');
    expect(comments.paginationGuidance).toMatch(/list_jira_comments.*startAt.*0/i);
  });

  it('requires listing from zero even when embedded comments are the latest page', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, handlers } = fixture();
    get.mockResolvedValueOnce({
      data: {
        id: '1',
        key: 'P-1',
        fields: {
          comment: {
            startAt: 0,
            maxResults: 2,
            total: 6,
            comments: [
              { id: '5', body: 'fifth' },
              { id: '6', body: 'sixth' },
            ],
          },
        },
      },
    });
    get.mockResolvedValueOnce({
      data: {
        startAt: 0,
        maxResults: 2,
        total: 6,
        comments: [
          { id: '1', body: 'first' },
          { id: '2', body: 'second' },
        ],
      },
    });
    const comments = data(await handlers.readJiraIssue({ issueKey: 'P-1' })).comments;
    expect(comments).toMatchObject({ startAt: 0, maxResults: 2, total: 6, returnedCount: 2 });
    expect(comments.comments.map((comment: { id: string }) => comment.id)).toEqual(['5', '6']);
    expect(comments).not.toHaveProperty('nextStartAt');
    expect(comments).not.toHaveProperty('isLast');
    expect(comments.paginationGuidance).toMatch(/list_jira_comments.*startAt.*0/i);
    const first = data(
      await handlers.listJiraComments({ issueKey: 'P-1', startAt: 0, maxResults: 2 })
    );
    expect(first.comments.map((comment: { id: string }) => comment.id)).toEqual(['1', '2']);
    expect(first.nextStartAt).toBe(2);
  });

  it('rejects empty standalone pages when the known total says comments remain', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, handlers } = fixture();
    get.mockResolvedValueOnce({ data: { startAt: 2, maxResults: 2, total: 8, comments: [] } });
    const result = await handlers.listJiraComments({ issueKey: 'P-1', startAt: 2, maxResults: 2 });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(/inconsistent.*pagination/i);
    get.mockResolvedValueOnce({ data: { startAt: 8, maxResults: 2, total: 8, comments: [] } });
    expect(
      data(await handlers.listJiraComments({ issueKey: 'P-1', startAt: 8, maxResults: 2 }))
    ).toMatchObject({
      startAt: 8,
      total: 8,
      comments: [],
      isLast: true,
    });
  });

  it.each([
    { type: 'role', value: 'Admins' },
    { type: 'group', value: 'private', identifier: 'group-id' },
  ])('forwards the fetched restriction exactly: $type', async (visibility) => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, put, handlers } = fixture();
    get.mockResolvedValue({ status: 200, data: { id: '123', visibility } });
    put.mockResolvedValue({ status: 200, data: { id: '123', visibility } });
    const result = await handlers.updateJiraComment({
      issueKey: 'P-1',
      commentId: '123',
      body: 'x',
    });
    expect(result.isError).not.toBe(true);
    expect(put).toHaveBeenCalledWith(
      `/rest/api/${version}/issue/P-1/comment/123`,
      expect.objectContaining({ visibility })
    );
    expect(get.mock.invocationCallOrder[0]).toBeLessThan(put.mock.invocationCallOrder[0]);
  });

  it('does not update when prefetch fails or has invalid visibility', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, put, handlers } = fixture();
    const invalidResponses = [
      { status: 403, data: { errorMessages: ['Forbidden'] } },
      { status: 200, data: null },
      { status: 200, data: {} },
      { status: 200, data: [] },
      { status: 200, data: { id: '123', visibility: null } },
      { status: 200, data: { id: '123', visibility: {} } },
      { status: 200, data: { id: '123', visibility: { type: 'other', value: 'x' } } },
      { status: 200, data: { id: '123', visibility: { type: 'role', value: '' } } },
    ];
    for (const response of invalidResponses) {
      get.mockResolvedValueOnce(response);
      expect(
        (await handlers.updateJiraComment({ issueKey: 'P-1', commentId: '123', body: 'x' })).isError
      ).toBe(true);
    }
    get.mockRejectedValueOnce(new Error('read failed'));
    expect(
      (await handlers.updateJiraComment({ issueKey: 'P-1', commentId: '123', body: 'x' })).isError
    ).toBe(true);
    expect(put).not.toHaveBeenCalled();
  });

  it('returns bounded issue comment previews and directional links and subtasks', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, handlers } = fixture();
    const comments = Array.from({ length: 15 }, (_, i) => ({
      id: String(i + 1),
      author: { displayName: 'Jane' },
      created: '2024-01-01',
      body: deployment === 'server' ? 'a'.repeat(300) : adf,
    }));
    get.mockResolvedValue({
      data: {
        id: '1',
        key: 'P-1',
        fields: {
          summary: 'Original summary',
          labels: ['keep'],
          status: { name: 'Open' },
          comment: { startAt: 0, maxResults: 15, total: 20, comments },
          issuelinks: [
            {
              id: '10',
              type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
              outwardIssue: {
                id: '2',
                key: 'P-2',
                fields: { summary: 'out', status: { name: 'Done' } },
              },
            },
            {
              id: '11',
              type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' },
              inwardIssue: { id: '3', key: 'P-3', fields: { summary: 'in' } },
            },
          ],
          subtasks: [
            { id: '4', key: 'P-4', fields: { summary: 'child', status: { name: 'Open' } } },
          ],
        },
      },
    });
    const result = data(await handlers.readJiraIssue({ issueKey: 'P-1' }));
    expect(result.fields).toMatchObject({
      summary: 'Original summary',
      status: 'Open',
      labels: ['keep'],
    });
    expect(result.comments).toMatchObject({
      startAt: 0,
      maxResults: 15,
      total: 20,
      returnedCount: 10,
    });
    expect(result.comments).not.toHaveProperty('isLast');
    expect(result.comments).not.toHaveProperty('nextStartAt');
    expect(result.comments.paginationGuidance).toMatch(/list_jira_comments.*startAt.*0/i);
    expect(result.comments.comments).toHaveLength(10);
    expect(result.comments.comments[0]).toMatchObject({ id: '1', author: 'Jane' });
    expect(result.comments.comments[0].bodyPreview.length).toBeLessThanOrEqual(200);
    expect(result.comments.comments[0]).not.toHaveProperty('body');
    expect(result.linkedIssues).toEqual([
      expect.objectContaining({
        linkId: '10',
        id: '2',
        direction: 'outward',
        relationship: 'blocks',
        key: 'P-2',
        summary: 'out',
        status: 'Done',
      }),
      expect.objectContaining({
        linkId: '11',
        id: '3',
        direction: 'inward',
        relationship: 'is blocked by',
        key: 'P-3',
        summary: 'in',
      }),
    ]);
    expect(result.subtasks).toEqual([
      expect.objectContaining({ key: 'P-4', summary: 'child', status: 'Open' }),
    ]);
  });

  it('distinguishes missing and null comment fields from empty pages', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const { get, handlers } = fixture();
    for (const comment of [undefined, null]) {
      get.mockResolvedValueOnce({ data: { id: '1', key: 'P-1', fields: { comment } } });
      const result = data(await handlers.readJiraIssue({ issueKey: 'P-1' }));
      expect(result.comments).toBeUndefined();
    }
    get.mockResolvedValueOnce({
      data: {
        id: '1',
        key: 'P-1',
        fields: {
          comment: { startAt: 0, maxResults: 0, total: 0, comments: [] },
        },
      },
    });
    expect(data(await handlers.readJiraIssue({ issueKey: 'P-1' })).comments).toMatchObject({
      comments: [],
      total: 0,
      returnedCount: 0,
    });
    get.mockResolvedValueOnce({
      data: {
        id: '1',
        key: 'P-1',
        fields: {
          comment: {
            startAt: 0,
            maxResults: 2,
            total: 2,
            comments: [null, { id: '1', body: null }],
          },
        },
      },
    });
    expect(data(await handlers.readJiraIssue({ issueKey: 'P-1' })).comments).toMatchObject({
      total: 2,
      returnedCount: 2,
      comments: [{}, { id: '1' }],
    });
  });
});

it('preserves supplied Cloud ADF and refuses it on Server', async () => {
  const { get, put, handlers } = fixture();
  vi.stubEnv('JIRA_DEPLOYMENT', 'cloud');
  get.mockResolvedValue({ data: { id: '1' } });
  put.mockResolvedValue({ data: { id: '1', body: adf } });
  expect(
    data(await handlers.updateJiraComment({ issueKey: 'P-1', commentId: '1', body: adf })).body
  ).toEqual(adf);
  expect(put).toHaveBeenCalledWith('/rest/api/3/issue/P-1/comment/1', { body: adf });
  vi.stubEnv('JIRA_DEPLOYMENT', 'server');
  expect(
    (await handlers.updateJiraComment({ issueKey: 'P-1', commentId: '1', body: adf })).isError
  ).toBe(true);
  expect(put).toHaveBeenCalledTimes(1);
});

it('rejects malformed ADF and ignores attempts to supply visibility directly', async () => {
  const { get, put, handlers } = fixture();
  vi.stubEnv('JIRA_DEPLOYMENT', 'cloud');
  for (const body of [
    null,
    {},
    { type: 'doc', version: 2, content: [] },
    { type: 'doc', version: 1, content: null },
  ]) {
    expect(
      (await handlers.updateJiraComment({ issueKey: 'P-1', commentId: '1', body: body as never }))
        .isError
    ).toBe(true);
  }
  get.mockResolvedValue({ data: { id: '1' } });
  put.mockResolvedValue({ data: { id: '1', body: adf } });
  await handlers.updateJiraComment({
    issueKey: 'P-1',
    commentId: '1',
    body: adf,
    visibility: { type: 'role', value: 'public' },
  } as never);
  expect(put).toHaveBeenCalledOnce();
  expect(put.mock.calls[0][1]).toEqual({ body: adf });
});

it('surfaces a Cloud inherited-visibility rejection without retrying unrestricted', async () => {
  const { get, put, handlers } = fixture();
  vi.stubEnv('JIRA_DEPLOYMENT', 'cloud');
  const visibility = { type: 'role', value: 'Private' };
  get.mockResolvedValue({ data: { id: '1', visibility } });
  put.mockResolvedValue({
    status: 400,
    data: { errorMessages: ['Visibility inherited from parent'] },
  });
  const result = await handlers.updateJiraComment({ issueKey: 'P-1', commentId: '1', body: 'x' });
  expect(result.isError).toBe(true);
  expect((result.content[0] as { text: string }).text).toContain(
    'Visibility inherited from parent'
  );
  expect(put).toHaveBeenCalledOnce();
  expect(put.mock.calls[0][1].visibility).toEqual(visibility);
});

it('renders nested ADF mentions and hard breaks within the preview limit', async () => {
  const { get, handlers } = fixture();
  vi.stubEnv('JIRA_DEPLOYMENT', 'cloud');
  get.mockResolvedValue({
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
              id: '1',
              body: {
                type: 'doc',
                content: [
                  {
                    type: 'blockquote',
                    content: [
                      {
                        type: 'paragraph',
                        content: [
                          { type: 'text', text: 'a' },
                          { type: 'mention', attrs: { id: 'i', text: '@Jane' } },
                          { type: 'hardBreak' },
                          { type: 'text', text: 'z'.repeat(300) },
                        ],
                      },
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
  const preview = data(await handlers.readJiraIssue({ issueKey: 'P-1' })).comments.comments[0]
    .bodyPreview;
  expect(preview).toBe('a@Jane\n' + 'z'.repeat(193));
  expect(preview.length).toBe(200);
});

it('separates nested paragraphs and renders inline and block card URLs within the preview bound', async () => {
  const { get, handlers } = fixture();
  vi.stubEnv('JIRA_DEPLOYMENT', 'cloud');
  const firstUrl = 'https://example.test/inline';
  const secondUrl = 'https://example.test/block';
  const thirdUrl = 'https://example.test/second-block';
  const body = {
    type: 'doc',
    content: [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'First ' },
          { type: 'inlineCard', attrs: { url: firstUrl } },
        ],
      },
      {
        type: 'blockquote',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
          {
            type: 'paragraph',
            content: [
              { type: 'mention', attrs: { text: '@Jane' } },
              { type: 'hardBreak' },
              { type: 'text', text: 'third' },
            ],
          },
        ],
      },
      { type: 'blockCard', attrs: { url: secondUrl } },
      { type: 'blockCard', attrs: { url: thirdUrl } },
    ],
  };
  get.mockResolvedValue({
    data: {
      id: '1',
      key: 'P-1',
      fields: {
        comment: { startAt: 0, maxResults: 1, total: 1, comments: [{ id: '1', body }] },
      },
    },
  });
  const preview = data(await handlers.readJiraIssue({ issueKey: 'P-1' })).comments.comments[0]
    .bodyPreview;
  expect(preview).toBe(`First ${firstUrl}\nSecond\n@Jane\nthird\n${secondUrl}\n${thirdUrl}`);
  const longUrl = `https://example.test/${'x'.repeat(300)}`;
  body.content = [{ type: 'blockCard', attrs: { url: longUrl } }];
  const bounded = data(await handlers.readJiraIssue({ issueKey: 'P-1' })).comments.comments[0]
    .bodyPreview;
  expect(bounded).toBe(longUrl.slice(0, 200));
});

it('describes the new tools and comment pagination contract', () => {
  for (const name of ['list_jira_comments', 'read_jira_comment', 'update_jira_comment']) {
    const tool = jiraTools.find((item) => item.name === name);
    expect(tool).toBeDefined();
    expect(tool?.inputSchema.required).toContain('issueKey');
  }
  expect(jiraTools.find((item) => item.name === 'read_jira_issue')?.description).toContain(
    'list_jira_comments'
  );
});
