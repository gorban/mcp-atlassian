import { afterEach, describe, expect, it, vi } from 'vitest';
import { createJiraClient } from '../utils/http-client.js';

describe('Jira Server transport security', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('refuses to transmit a personal access token over remote plaintext HTTP', () => {
    vi.stubEnv('JIRA_DEPLOYMENT', 'server');
    vi.stubEnv('ATLASSIAN_BASE_URL', 'http://jira.example.test');
    vi.stubEnv('ATLASSIAN_API_TOKEN', 'test-token');

    expect(() => createJiraClient()).toThrow(/https/i);
  });
});
