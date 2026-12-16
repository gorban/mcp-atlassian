import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AxiosInstance } from 'axios';
import { JiraHandlers } from '../jira/handlers.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('comment update visibility', () => {
  it.each([
    ['server', '2'],
    ['cloud', '3'],
  ])('retains the current restriction on %s', async (deployment, version) => {
    vi.stubEnv('JIRA_DEPLOYMENT', deployment);
    const visibility = { type: 'role', value: 'Administrators' };
    const get = vi.fn().mockResolvedValue({
      status: 200,
      data: { id: '123', visibility },
    });
    const put = vi.fn().mockResolvedValue({
      status: 200,
      data: { id: '123', visibility },
    });
    const client = { get, put, defaults: { baseURL: 'https://jira.example.test' } };
    const handlers = new JiraHandlers(client as unknown as AxiosInstance);

    const result = await handlers.updateJiraComment({
      issueKey: 'P-1',
      commentId: '123',
      body: 'updated',
    });

    expect(result.isError).not.toBe(true);
    expect(get).toHaveBeenCalledWith(`/rest/api/${version}/issue/P-1/comment/123`);
    expect(put).toHaveBeenCalledWith(
      `/rest/api/${version}/issue/P-1/comment/123`,
      expect.objectContaining({ visibility })
    );
  });

  it('does not send an update if reading the existing comment fails', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    const get = vi.fn().mockResolvedValue({
      status: 403,
      data: { errorMessages: ['Forbidden'] },
    });
    const put = vi.fn();
    const handlers = new JiraHandlers({
      get,
      put,
      defaults: { baseURL: 'https://jira.example.test' },
    } as unknown as AxiosInstance);

    const result = await handlers.updateJiraComment({
      issueKey: 'P-1',
      commentId: '123',
      body: 'updated',
    });

    expect(result.isError).toBe(true);
    expect(put).not.toHaveBeenCalled();
  });

  it('does not update when the returned comment does not match the requested ID', async () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    const get = vi.fn().mockResolvedValue({ status: 200, data: { id: '456' } });
    const put = vi.fn();
    const handlers = new JiraHandlers({
      get,
      put,
      defaults: { baseURL: 'https://jira.example.test' },
    } as unknown as AxiosInstance);

    const result = await handlers.updateJiraComment({
      issueKey: 'P-1',
      commentId: '123',
      body: 'updated',
    });

    expect(result.isError).toBe(true);
    expect(put).not.toHaveBeenCalled();
  });
});
