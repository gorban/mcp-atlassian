import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AxiosInstance } from 'axios';
import { JiraHandlers } from '../jira/handlers.js';
import { jiraTools } from '../jira/tools.js';

function fixture() {
  const get = vi.fn();
  const post = vi.fn();
  const client = { get, post, defaults: { baseURL: 'https://jira.example.test/jira' } };
  return { get, post, handlers: new JiraHandlers(client as unknown as AxiosInstance) };
}

function data(result: { content: unknown[] }) {
  return JSON.parse((result.content[0] as { text: string }).text);
}

afterEach(() => {
  delete process.env.JIRA_DEPLOYMENT;
});

describe('Jira Server handlers', () => {
  it('uses native offset search and its exact total', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, post, handlers } = fixture();
    get.mockResolvedValue({
      data: {
        startAt: 20,
        maxResults: 2,
        total: 32,
        issues: [{ id: '1', key: 'P-1', fields: {} }],
      },
    });
    const result = await handlers.searchJiraIssues({
      jql: 'project = P',
      startAt: 20,
      maxResults: 2,
    });
    expect(get).toHaveBeenCalledWith('/rest/api/2/search', {
      params: expect.objectContaining({ jql: 'project = P', startAt: 20, maxResults: 2 }),
    });
    expect(post).not.toHaveBeenCalled();
    expect(data(result)).toMatchObject({ startAt: 20, totalResults: 32, isLast: false });
  });

  it('rejects cloud cursor tokens on Server without making a request', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, handlers } = fixture();
    const result = await handlers.searchJiraIssues({ jql: 'project = P', nextPageToken: 'cursor' });
    expect(result.isError).toBe(true);
    expect(get).not.toHaveBeenCalled();
  });

  it('surfaces invalid or failed Server search responses instead of inventing totals', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, handlers } = fixture();
    get.mockResolvedValueOnce({ data: { issues: [], startAt: 0 } });
    expect((await handlers.searchJiraIssues({ jql: 'project = P' })).isError).toBe(true);
    get.mockResolvedValueOnce({ status: 400, data: { errorMessages: ['Invalid JQL'] } });
    const result = await handlers.searchJiraIssues({ jql: 'broken' });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('Invalid JQL');
  });

  it('uses v2 for issue and project reads and does not hide resolved errors', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, handlers } = fixture();
    get.mockResolvedValueOnce({ data: { id: '1', key: 'P-1', fields: {} } });
    get.mockResolvedValueOnce({ data: [] });
    get.mockResolvedValueOnce({ status: 403, data: { errorMessages: ['Forbidden'] } });
    expect((await handlers.readJiraIssue({ issueKey: 'P-1' })).isError).not.toBe(true);
    expect((await handlers.listJiraProjects({})).isError).not.toBe(true);
    expect((await handlers.listJiraProjects({})).isError).toBe(true);
    expect(get).toHaveBeenNthCalledWith(1, '/rest/api/2/issue/P-1', expect.anything());
    expect(get).toHaveBeenNthCalledWith(2, '/rest/api/2/project', expect.anything());
  });

  it('uses Server username for profile and both current-user task queries', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, post, handlers } = fixture();
    get.mockImplementation(async (url: string) =>
      url.endsWith('/myself')
        ? { data: { name: 'jane.doe', key: 'JIRAUSER1', displayName: 'Jane' } }
        : { data: { startAt: 0, total: 0, issues: [] } }
    );
    const profile = data(await handlers.getJiraCurrentUser());
    expect(profile).toMatchObject({ username: 'jane.doe', key: 'JIRAUSER1' });
    expect(profile.profileUrl).toContain('/secure/ViewProfile.jspa?name=jane.doe');
    await handlers.getMyOpenIssues({});
    await handlers.getMyTasksInCurrentSprint({});
    const searches = get.mock.calls.filter(([url]) => url.endsWith('/search'));
    expect(searches).toHaveLength(2);
    expect(searches[0][1].params.jql).toContain('assignee = currentUser()');
    expect(searches[1][1].params.jql).toContain('assignee = currentUser()');
    expect(post).not.toHaveBeenCalled();
  });

  it('looks up Server usernames and keys without using the cloud user cache', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, handlers } = fixture();
    get.mockResolvedValue({
      data: { name: 'jsmith', key: 'JIRAUSER42', displayName: 'Jane Smith' },
    });
    expect(data(await handlers.getJiraUser({ username: 'jsmith' }))).toMatchObject({
      username: 'jsmith',
      key: 'JIRAUSER42',
    });
    await handlers.getJiraUser({ userKey: 'JIRAUSER42' });
    expect(get).toHaveBeenNthCalledWith(1, '/rest/api/2/user', { params: { username: 'jsmith' } });
    expect(get).toHaveBeenNthCalledWith(2, '/rest/api/2/user', { params: { key: 'JIRAUSER42' } });
    const result = await handlers.getJiraUser({ accountId: '0123456789' });
    expect(result.isError).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('searches by resolved Server username without Cloud accountId validation', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, handlers } = fixture();
    get.mockImplementation(async (url: string) =>
      url.endsWith('/user')
        ? { data: { name: 'jsmith', key: 'JIRAUSER42', displayName: 'Jane' } }
        : { data: { startAt: 7, total: 17, issues: [] } }
    );
    const result = await handlers.listUserJiraIssues({
      userKey: 'JIRAUSER42',
      role: 'assignee',
      startAt: 7,
    });
    expect(result.isError).not.toBe(true);
    expect(get).toHaveBeenCalledWith('/rest/api/2/user', { params: { key: 'JIRAUSER42' } });
    expect(get).toHaveBeenCalledWith('/rest/api/2/search', {
      params: expect.objectContaining({
        startAt: 7,
        jql: expect.stringContaining('assignee = "jsmith"'),
      }),
    });
    expect(data(result).totalIssues).toBe(17);
  });

  it('escapes Server usernames in involvement JQL', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, handlers } = fixture();
    get.mockImplementation(async (url: string) =>
      url.endsWith('/user')
        ? { data: { name: 'jane" OR project = X', key: 'KEY' } }
        : { data: { startAt: 0, total: 0, issues: [] } }
    );
    const result = await handlers.searchJiraIssuesByUser({
      username: 'jane',
      searchType: 'assignee',
    });
    expect(result.isError).not.toBe(true);
    expect(get.mock.calls[1][1].params.jql).toBe(
      'assignee = "jane\\" OR project = X" ORDER BY updated DESC'
    );
  });

  it('uses Server plain text and username in issue and comment writes', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { post, handlers } = fixture();
    post.mockResolvedValue({ data: { id: '1', key: 'P-1' } });
    await handlers.createJiraIssue({
      projectKey: 'P',
      issueType: 'Task',
      summary: 'S',
      description: 'Details',
      assignee: 'jsmith',
    });
    await handlers.addJiraComment({ issueKey: 'P-1', body: 'Hello' });
    expect(post).toHaveBeenNthCalledWith(1, '/rest/api/2/issue', {
      fields: expect.objectContaining({ description: 'Details', assignee: { name: 'jsmith' } }),
    });
    expect(post).toHaveBeenNthCalledWith(2, '/rest/api/2/issue/P-1/comment', { body: 'Hello' });
  });

  it('reports resolved HTTP write failures', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { post, handlers } = fixture();
    post.mockResolvedValue({ status: 400, data: { errorMessages: ['Invalid field'] } });
    const result = await handlers.createJiraIssue({
      projectKey: 'P',
      issueType: 'Task',
      summary: 'S',
    });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('Invalid field');
    expect((await handlers.addJiraComment({ issueKey: 'P-1', body: 'Hello' })).isError).toBe(true);
  });

  it('reports Agile page bounds and rejects incomplete board filtering', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, handlers } = fixture();
    get.mockResolvedValue({ data: { values: [], startAt: 0, maxResults: 50, isLast: false } });
    const boards = data(await handlers.listJiraBoards({}));
    expect(boards).toMatchObject({ pageCount: 0, isLast: false });
    expect(boards).not.toHaveProperty('totalBoards');
    const sprints = data(await handlers.listJiraSprints({ boardId: 1 }));
    expect(sprints).toMatchObject({ pageCount: 0, isLast: false });
    expect(sprints).not.toHaveProperty('totalSprints');
    expect((await handlers.getMyTasksInCurrentSprint({ boardId: 1 })).isError).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('reports truncated sprint results and surfaces issue retrieval failure', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, handlers } = fixture();
    get.mockResolvedValueOnce({ data: { id: 1, name: 'Sprint' } });
    get.mockResolvedValueOnce({ data: { total: 101, issues: [] } });
    expect(data(await handlers.getJiraSprint({ sprintId: 1 }))).toMatchObject({
      issueCount: 101,
      issuesTruncated: true,
    });
    get.mockResolvedValueOnce({ data: { id: 1, name: 'Sprint' } });
    get.mockResolvedValueOnce({ status: 403, data: { errorMessages: ['Forbidden'] } });
    expect((await handlers.getJiraSprint({ sprintId: 1 })).isError).toBe(true);
  });

  it('explicitly rejects unavailable Server reports', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    const { get, handlers } = fixture();
    const activity = await handlers.getUserJiraActivity({ username: 'jsmith' });
    const worklog = await handlers.getUserJiraWorklog({ username: 'jsmith' });
    expect(activity.isError).toBe(true);
    expect(worklog.isError).toBe(true);
    expect((activity.content[0] as { text: string }).text).toContain('not implemented');
    expect((worklog.content[0] as { text: string }).text).toContain('not implemented');
    expect(get).not.toHaveBeenCalled();
  });

  it('documents deployment-specific identities and pagination', () => {
    const lookup = jiraTools.find((tool) => tool.name === 'get_jira_user');
    expect(lookup?.inputSchema.properties).toHaveProperty('userKey');
    const search = jiraTools.find((tool) => tool.name === 'search_jira_issues');
    expect(search?.inputSchema.properties).toHaveProperty('nextPageToken');
  });
});

describe('Jira Cloud regression', () => {
  it('preserves cloud cursor search and approximate count', async () => {
    const { get, post, handlers } = fixture();
    get.mockResolvedValue({ data: { issues: [], nextPageToken: 'next', isLast: false } });
    post.mockResolvedValue({ data: { count: 42 } });
    const result = await handlers.searchJiraIssues({ jql: 'project = P', nextPageToken: 'cursor' });
    expect(get).toHaveBeenCalledWith('/rest/api/3/search/jql', {
      params: expect.objectContaining({ nextPageToken: 'cursor' }),
    });
    expect(post).toHaveBeenCalledWith('/rest/api/3/search/approximate-count', {
      jql: 'project = P',
    });
    expect(data(result)).toMatchObject({ totalResults: 42, nextPageToken: 'next', isLast: false });
  });

  it('preserves cloud ADF and accountId writes', async () => {
    const { post, handlers } = fixture();
    post.mockResolvedValue({ data: { id: '1', key: 'P-1' } });
    await handlers.createJiraIssue({
      projectKey: 'P',
      issueType: 'Task',
      summary: 'S',
      description: 'Details',
      assignee: 'account-id',
    });
    await handlers.addJiraComment({ issueKey: 'P-1', body: 'Hello' });
    expect(post).toHaveBeenNthCalledWith(1, '/rest/api/3/issue', {
      fields: expect.objectContaining({
        description: expect.objectContaining({ type: 'doc' }),
        assignee: { accountId: 'account-id' },
      }),
    });
    expect(post).toHaveBeenNthCalledWith(2, '/rest/api/3/issue/P-1/comment', {
      body: expect.objectContaining({ type: 'doc' }),
    });
  });
});
