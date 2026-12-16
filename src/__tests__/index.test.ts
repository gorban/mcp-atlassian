import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock all the dependencies to prevent execution issues
vi.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: vi.fn(() => ({
    setRequestHandler: vi.fn(),
    connect: vi.fn(),
  })),
}));

vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({
  StdioServerTransport: vi.fn(),
}));

vi.mock('../utils/http-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/http-client.js')>();
  return {
    createAtlassianClient: vi.fn(() => ({ defaults: { baseURL: 'https://test.atlassian.net' } })),
    createJiraClient: vi.fn(() => ({ defaults: { baseURL: 'https://test.atlassian.net' } })),
    getJiraDeployment: actual.getJiraDeployment,
  };
});

vi.mock('../confluence/handlers.js', () => ({
  ConfluenceHandlers: vi.fn().mockImplementation(() => {
    const handlers = {
      getConfluenceCurrentUser: vi.fn(),
      getConfluenceUser: vi.fn(),
      readConfluencePage: vi.fn(),
      searchConfluencePagesByUser: vi.fn(),
      listUserConfluencePages: vi.fn(),
      listUserConfluenceAttachments: vi.fn(),
      searchConfluencePages: vi.fn(),
      listConfluenceSpaces: vi.fn(),
      getConfluenceSpace: vi.fn(),
      listConfluenceAttachments: vi.fn(),
      downloadConfluenceAttachment: vi.fn(),
      uploadConfluenceAttachment: vi.fn(),
      downloadConfluencePageComplete: vi.fn(),
      createConfluencePage: vi.fn(),
      updateConfluencePage: vi.fn(),
      listConfluencePageChildren: vi.fn(),
      listConfluencePageAncestors: vi.fn(),
      addConfluenceComment: vi.fn(),
      findConfluenceUsers: vi.fn(),
      getConfluenceLabels: vi.fn(),
      addConfluenceLabels: vi.fn(),
      exportConfluencePage: vi.fn(),
      getMyRecentConfluencePages: vi.fn(),
      getConfluencePagesMentioningMe: vi.fn(),
    };
    for (const [name, handler] of Object.entries(handlers)) {
      handler.mockResolvedValue({ content: [{ type: 'text', text: name }] });
    }
    return handlers;
  }),
}));

vi.mock('../jira/handlers.js', () => ({
  JiraHandlers: vi.fn().mockImplementation(() => ({
    getJiraCurrentUser: vi.fn(),
    readJiraIssue: vi.fn(),
    searchJiraIssues: vi.fn(),
    listJiraProjects: vi.fn(),
    createJiraIssue: vi.fn(),
    addJiraComment: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'added' }] }),
    listJiraComments: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'listed' }] }),
    readJiraComment: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'read' }] }),
    updateJiraComment: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'updated' }] }),
    listJiraBoards: vi.fn(),
    listJiraSprints: vi.fn(),
    getJiraSprint: vi.fn(),
    getMyTasksInCurrentSprint: vi.fn(),
    getMyOpenIssues: vi.fn(),
    getJiraUser: vi.fn(),
    searchJiraIssuesByUser: vi.fn(),
    listUserJiraIssues: vi.fn(),
    getUserJiraActivity: vi.fn(),
    getUserJiraWorklog: vi.fn(),
  })),
}));

describe('AtlassianMCPServer Module', () => {
  const originalEnv = process.env;
  const eventEmitter: NodeJS.EventEmitter = process;
  const lifecycleEvents = ['uncaughtException', 'unhandledRejection', 'SIGINT', 'SIGTERM'] as const;
  let originalListeners: Map<string, Set<Function>>;

  beforeEach(() => {
    originalListeners = new Map(
      lifecycleEvents.map((event) => [event, new Set(eventEmitter.listeners(event))])
    );
    // Set up valid environment for all tests
    process.env = {
      ...originalEnv,
      ATLASSIAN_BASE_URL: 'https://test.atlassian.net',
      ATLASSIAN_EMAIL: 'test@example.com',
      ATLASSIAN_API_TOKEN: 'test-token',
      JIRA_DEPLOYMENT: 'cloud',
    };
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
    for (const event of lifecycleEvents) {
      for (const listener of eventEmitter.listeners(event)) {
        if (!originalListeners.get(event)?.has(listener)) {
          eventEmitter.removeListener(event, listener as (...args: unknown[]) => void);
        }
      }
    }
  });

  it('should import without throwing errors when environment is valid', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(async () => {
      await import('../index.js');
    }).not.toThrow();

    consoleSpy.mockRestore();
  });

  it('should create required instances when imported', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await import('../index.js');

    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { createAtlassianClient, createJiraClient } = await import('../utils/http-client.js');
    const { ConfluenceHandlers } = await import('../confluence/handlers.js');
    const { JiraHandlers } = await import('../jira/handlers.js');

    expect(Server).toHaveBeenCalled();
    expect(createAtlassianClient).toHaveBeenCalled();
    expect(createJiraClient).toHaveBeenCalled();
    expect(ConfluenceHandlers).toHaveBeenCalledWith(
      vi.mocked(createAtlassianClient).mock.results[0].value
    );
    expect(JiraHandlers).toHaveBeenCalledWith(vi.mocked(createJiraClient).mock.results[0].value);

    consoleSpy.mockRestore();
  });

  it('starts in server mode without an email', async () => {
    process.env.JIRA_DEPLOYMENT = 'server';
    delete process.env.ATLASSIAN_EMAIL;
    await expect(import('../index.js')).resolves.toBeDefined();
    const { JiraHandlers } = await import('../jira/handlers.js');
    expect(JiraHandlers).toHaveBeenCalled();
  });

  it.each(['cloud', 'server'])('routes Jira comment tools in %s mode', async (deployment) => {
    process.env.JIRA_DEPLOYMENT = deployment;
    await import('../index.js');
    const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
    const { JiraHandlers } = await import('../jira/handlers.js');
    const handlers = vi.mocked(JiraHandlers).mock.results[0].value;
    const server = vi.mocked(Server).mock.results[0].value;
    const calls = vi.mocked(server.setRequestHandler).mock.calls;
    const listTools = calls[0][1] as unknown as () => Promise<{ tools: { name: string }[] }>;
    const callTool = calls[1][1] as unknown as (request: {
      params: { name: string; arguments: Record<string, unknown> };
    }) => Promise<{ isError?: boolean; content: { text: string }[] }>;
    const listed = await listTools();

    for (const [name, method, expected] of [
      ['add_jira_comment', 'addJiraComment', 'added'],
      ['list_jira_comments', 'listJiraComments', 'listed'],
      ['read_jira_comment', 'readJiraComment', 'read'],
      ['update_jira_comment', 'updateJiraComment', 'updated'],
    ]) {
      expect(listed.tools.some((tool) => tool.name === name)).toBe(true);
      const args = { issueKey: 'P-1', commentId: '123', body: 'updated', startAt: 1 };
      const result = await callTool({ params: { name, arguments: args } });
      expect(result.isError).not.toBe(true);
      expect(result.content[0].text).toBe(expected);
      expect(handlers[method as keyof typeof handlers]).toHaveBeenCalledWith(args);
    }
  });

  it.each([undefined, 'test@example.com'])(
    'does not initialize, advertise, or register Confluence in Server mode (email: %s)',
    async (email) => {
      process.env.JIRA_DEPLOYMENT = 'server';
      if (email) process.env.ATLASSIAN_EMAIL = email;
      else delete process.env.ATLASSIAN_EMAIL;

      await import('../index.js');
      const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
      const { createAtlassianClient } = await import('../utils/http-client.js');
      const { ConfluenceHandlers } = await import('../confluence/handlers.js');
      const { confluenceTools } = await import('../confluence/tools.js');
      const { jiraTools } = await import('../jira/tools.js');
      const { Logger } = await import('../utils/logger.js');
      const logError = vi.spyOn(Logger, 'logError').mockImplementation(() => {});
      const server = vi.mocked(Server).mock.results[0].value;
      const calls = vi.mocked(server.setRequestHandler).mock.calls;
      const listTools = calls[0][1] as unknown as () => Promise<{ tools: { name: string }[] }>;
      const callTool = calls[1][1] as unknown as (request: {
        params: { name: string; arguments: Record<string, unknown> };
      }) => Promise<{ isError?: boolean; content: { text: string }[] }>;
      const listedNames = (await listTools()).tools.map((tool) => tool.name);

      expect(createAtlassianClient).not.toHaveBeenCalled();
      expect(ConfluenceHandlers).not.toHaveBeenCalled();
      expect(listedNames).toEqual(jiraTools.map((tool) => tool.name));
      for (const tool of confluenceTools) {
        expect(listedNames).not.toContain(tool.name);
        const result = await callTool({
          params: { name: tool.name, arguments: {} },
        });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(`Unknown tool: ${tool.name}`);
      }
      logError.mockRestore();
    }
  );

  it.each([undefined, '', 'cloud'])(
    'initializes and serves Confluence in Cloud mode (deployment: %s)',
    async (deployment) => {
      if (deployment === undefined) delete process.env.JIRA_DEPLOYMENT;
      else process.env.JIRA_DEPLOYMENT = deployment;
      await import('../index.js');
      const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
      const { createAtlassianClient } = await import('../utils/http-client.js');
      const { ConfluenceHandlers } = await import('../confluence/handlers.js');
      const { confluenceTools } = await import('../confluence/tools.js');
      const { jiraTools } = await import('../jira/tools.js');
      const { Logger } = await import('../utils/logger.js');
      const logError = vi.spyOn(Logger, 'logError').mockImplementation(() => {});
      const server = vi.mocked(Server).mock.results[0].value;
      const calls = vi.mocked(server.setRequestHandler).mock.calls;
      const listTools = calls[0][1] as unknown as () => Promise<{ tools: { name: string }[] }>;
      const callTool = calls[1][1] as unknown as (request: {
        params: { name: string; arguments: Record<string, unknown> };
      }) => Promise<{ isError?: boolean; content: { text: string }[] }>;

      expect(createAtlassianClient).toHaveBeenCalled();
      expect(ConfluenceHandlers).toHaveBeenCalled();
      expect((await listTools()).tools.map((tool) => tool.name)).toEqual([
        ...confluenceTools.map((tool) => tool.name),
        ...jiraTools.map((tool) => tool.name),
      ]);
      const result = await callTool({
        params: { name: 'get_confluence_current_user', arguments: {} },
      });
      expect(result.isError).not.toBe(true);
      expect(result.content[0].text).toBe('getConfluenceCurrentUser');
      for (const tool of confluenceTools) {
        const routed = await callTool({ params: { name: tool.name, arguments: {} } });
        expect(routed.isError).not.toBe(true);
        expect(routed.content[0].text).not.toContain(`Unknown tool: ${tool.name}`);
      }
      logError.mockRestore();
    }
  );

  it('should set up tools from both Confluence and Jira', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await import('../index.js');

    const { confluenceTools } = await import('../confluence/tools.js');
    const { jiraTools } = await import('../jira/tools.js');

    expect(confluenceTools).toBeDefined();
    expect(jiraTools).toBeDefined();
    expect(Array.isArray(confluenceTools)).toBe(true);
    expect(Array.isArray(jiraTools)).toBe(true);

    consoleSpy.mockRestore();
  });
});
