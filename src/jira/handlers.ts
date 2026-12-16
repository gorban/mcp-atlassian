import { isAxiosError, type AxiosInstance } from 'axios';
import { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { Logger } from '../utils/logger.js';
import {
  ReadJiraIssueArgs,
  SearchJiraIssuesArgs,
  ListJiraProjectsArgs,
  CreateJiraIssueArgs,
  AddJiraCommentArgs,
  ListJiraBoardsArgs,
  ListJiraSprintsArgs,
  GetJiraSprintArgs,
  GetMyTasksInCurrentSprintArgs,
  GetMyOpenIssuesArgs,
  GetJiraUserArgs,
  SearchJiraIssuesByUserArgs,
  ListUserJiraIssuesArgs,
  GetUserJiraActivityArgs,
  GetUserJiraWorklogArgs,
  JiraIssue,
  JiraProject,
  JiraUser,
  JiraBoard,
  JiraSprint,
  WorklogEntry,
  UserJiraWorklogResponse,
  JiraIssueCreatePayload,
  JiraCommentPayload,
} from '../types/index.js';
import { formatApiError, getJiraDeployment } from '../utils/http-client.js';
import {
  JqlBuilder,
  validateAccountId,
  validateProjectKeys,
  escapeJqlString,
} from '../utils/jql-sanitizer.js';
import {
  validatePagination,
  validateDateRange,
  validateStringArray,
  validateEnum,
  validateUserIdentification,
  validateString,
  validateNumber,
} from '../utils/input-validator.js';
import { getUserCache, createCacheKey, CachedUser } from '../utils/user-cache.js';
import {
  createEnhancedError,
  createValidationError,
  createUserNotFoundError,
} from '../utils/error-handler.js';
import { formatSeconds } from '../utils/time-formatter.js';

export class JiraHandlers {
  constructor(private client: AxiosInstance) {}

  private get isServer(): boolean {
    return getJiraDeployment() === 'server';
  }

  private get apiPath(): string {
    return this.isServer ? '/rest/api/2' : '/rest/api/3';
  }

  private async _getCurrentUser(): Promise<JiraUser> {
    const response = await this.client.get(`${this.apiPath}/myself`);
    if (this._statusCode(response) >= 400) {
      throw new Error(this._apiErrorText(this._statusCode(response), response.data));
    }
    return response.data;
  }

  private _statusCode(response: { status?: unknown }): number {
    // axios always provides status, but tests may not.
    return typeof response?.status === 'number' ? response.status : 200;
  }

  private _apiErrorText(status: number, data: unknown): string {
    const messages: string[] = [];
    const d = (data ?? {}) as Record<string, unknown>;

    if (typeof d.message === 'string' && d.message) {
      messages.push(d.message);
    }
    if (Array.isArray(d.errorMessages) && d.errorMessages.length > 0) {
      messages.push(...d.errorMessages.filter((m): m is string => typeof m === 'string'));
    }
    if (d.errors && typeof d.errors === 'object') {
      const entries = Object.entries(d.errors as Record<string, unknown>);
      if (entries.length > 0) {
        messages.push(
          entries
            .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
            .join(', ')
        );
      }
    }

    const base = messages.length > 0 ? messages.join(' | ') : 'Request failed';
    const boundedHint =
      status === 400 && /unbounded/i.test(base)
        ? ' (Jira now requires bounded JQL; add a restrictive clause like project = KEY or updated >= -30d.)'
        : '';

    return `API Error (${status}): ${base}${boundedHint}`;
  }

  private _errorResultFromResolvedResponse(
    operation: string,
    response: { status?: unknown; data?: unknown }
  ): CallToolResult {
    const status = this._statusCode(response);
    const text = `${operation} failed. ${this._apiErrorText(status, response?.data)}`;
    return { content: [{ type: 'text', text }], isError: true };
  }

  private async _jiraSearchJqlPage(params: {
    jql: string;
    maxResults: number;
    fields?: string;
    expand?: string;
    nextPageToken?: string;
  }): Promise<
    | {
        ok: true;
        issues: JiraIssue[];
        nextPageToken?: string;
        isLast: boolean;
      }
    | { ok: false; result: CallToolResult }
  > {
    let response;
    try {
      response = await this.client.get('/rest/api/3/search/jql', { params });
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === 400) {
        return {
          ok: false,
          result: this._errorResultFromResolvedResponse('Jira search', error.response),
        };
      }
      throw error;
    }
    const status = this._statusCode(response);
    if (status >= 400) {
      return { ok: false, result: this._errorResultFromResolvedResponse('Jira search', response) };
    }

    const data = response?.data ?? {};
    const issues: JiraIssue[] = Array.isArray(data.issues) ? data.issues : [];
    const nextPageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined;
    const isLast = data.isLast === true || !nextPageToken;

    return { ok: true, issues, nextPageToken, isLast };
  }

  private async _jiraSearchJqlWithStartAtShim(params: {
    jql: string;
    maxResults: number;
    startAt: number;
    fields?: string;
    expand?: string;
    nextPageToken?: string;
  }): Promise<
    | {
        ok: true;
        issues: JiraIssue[];
        nextPageToken?: string;
        isLast: boolean;
        total?: number;
      }
    | { ok: false; result: CallToolResult }
  > {
    if (this.isServer) {
      if (params.nextPageToken !== undefined) {
        return {
          ok: false,
          result: {
            content: [
              { type: 'text', text: 'nextPageToken is not supported on Jira Server; use startAt.' },
            ],
            isError: true,
          },
        };
      }
      const validation = validatePagination(params.startAt, params.maxResults);
      if (!validation.isValid) {
        return {
          ok: false,
          result: createValidationError(validation.errors, 'Jira search', 'jira'),
        };
      }
      const response = await this.client.get('/rest/api/2/search', {
        params: {
          jql: params.jql,
          maxResults: params.maxResults,
          startAt: params.startAt,
          fields: params.fields,
          expand: params.expand,
        },
      });
      if (this._statusCode(response) >= 400) {
        return {
          ok: false,
          result: this._errorResultFromResolvedResponse('Jira search', response),
        };
      }
      const data = response.data;
      if (
        !Array.isArray(data?.issues) ||
        !Number.isInteger(data?.total) ||
        data.total < 0 ||
        data?.startAt !== params.startAt
      ) {
        return {
          ok: false,
          result: {
            content: [
              { type: 'text', text: 'Jira Server search returned an invalid pagination response.' },
            ],
            isError: true,
          },
        };
      }
      return {
        ok: true,
        issues: data.issues,
        total: data.total,
        isLast: data.startAt + data.issues.length >= data.total,
      };
    }

    // Prefer cursor pagination if caller provides a token.
    if (params.nextPageToken) {
      return await this._jiraSearchJqlPage({
        jql: params.jql,
        maxResults: params.maxResults,
        fields: params.fields,
        expand: params.expand,
        nextPageToken: params.nextPageToken,
      });
    }

    // Compatibility shim for legacy startAt: fetch enough pages from the beginning and slice.
    const desiredEnd = params.startAt + params.maxResults;
    const pageSize = Math.min(100, Math.max(params.maxResults, 1));
    const collected: JiraIssue[] = [];

    let nextPageToken: string | undefined = undefined;
    let isLast = false;
    let lastToken: string | undefined = undefined;
    let safety = 0;

    while (!isLast && collected.length < desiredEnd) {
      safety += 1;
      if (safety > 250) {
        return {
          ok: false,
          result: {
            content: [
              {
                type: 'text',
                text: 'Jira search failed. Pagination safety limit exceeded while simulating startAt. Please reduce startAt/maxResults or use nextPageToken pagination.',
              },
            ],
            isError: true,
          },
        };
      }

      const page = await this._jiraSearchJqlPage({
        jql: params.jql,
        maxResults: pageSize,
        fields: params.fields,
        expand: params.expand,
        nextPageToken,
      });
      if (!page.ok) return page;

      collected.push(...page.issues);
      isLast = page.isLast;
      lastToken = nextPageToken;
      nextPageToken = page.nextPageToken;

      // Defensive termination: token missing/unchanged or empty page.
      if (!nextPageToken || nextPageToken === lastToken || page.issues.length === 0) {
        isLast = true;
      }
    }

    return {
      ok: true,
      issues: collected.slice(params.startAt, desiredEnd),
      nextPageToken,
      isLast,
    };
  }

  private async _jiraApproximateCount(
    jql: string
  ): Promise<{ ok: true; count: number } | { ok: false; errorText: string }> {
    try {
      const response = await this.client.post('/rest/api/3/search/approximate-count', { jql });
      const status = this._statusCode(response);
      if (status >= 400) {
        return { ok: false, errorText: this._apiErrorText(status, response?.data) };
      }
      const count = typeof response?.data?.count === 'number' ? response.data.count : 0;
      return { ok: true, count };
    } catch (error) {
      return { ok: false, errorText: formatApiError(error) };
    }
  }

  private async _jiraSearchCount(
    jql: string,
    search: { total?: number }
  ): Promise<{ ok: true; count: number } | { ok: false; errorText: string }> {
    if (this.isServer)
      return search.total === undefined
        ? { ok: false, errorText: 'Jira Server search did not return a total.' }
        : { ok: true, count: search.total };
    return this._jiraApproximateCount(jql);
  }

  async readJiraIssue(args: ReadJiraIssueArgs): Promise<CallToolResult> {
    try {
      const { issueKey, expand = 'fields,transitions,changelog' } = args;

      const issueKeyValidation = validateString(issueKey, 'issueKey', {
        required: true,
        maxLength: 255,
        pattern: /^[A-Z][A-Z0-9_]*-[0-9]+$/,
      });
      if (!issueKeyValidation.isValid) {
        return createValidationError(issueKeyValidation.errors, 'readJiraIssue', 'jira');
      }

      const response = await this.client.get(
        `${this.apiPath}/issue/${issueKeyValidation.sanitizedValue}`,
        {
          params: { expand },
        }
      );
      if (this._statusCode(response) >= 400)
        return this._errorResultFromResolvedResponse('Read Jira issue', response);

      const issue: JiraIssue = response.data;

      const result = {
        id: issue.id,
        key: issue.key,
        webUrl: `${this.client.defaults.baseURL}/browse/${issue.key}`,
        fields: {
          summary: issue.fields.summary,
          description: issue.fields.description,
          status: issue.fields.status?.name,
          priority: issue.fields.priority?.name,
          issueType: issue.fields.issuetype?.name,
          assignee: issue.fields.assignee?.displayName,
          reporter: issue.fields.reporter?.displayName,
          created: issue.fields.created,
          updated: issue.fields.updated,
          resolved: issue.fields.resolutiondate,
          labels: issue.fields.labels,
          components: issue.fields.components?.map((c: { name?: string }) => c.name),
        },
        transitions: issue.transitions?.map((t) => ({
          id: t.id,
          name: t.name,
          to: t.to.name,
        })),
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async searchJiraIssues(args: SearchJiraIssuesArgs): Promise<CallToolResult> {
    try {
      const { jql, maxResults = 50, startAt = 0, fields = '*all', nextPageToken } = args;

      const jqlValidation = validateString(jql, 'jql', { required: true, maxLength: 2000 });
      if (!jqlValidation.isValid) {
        return createValidationError(jqlValidation.errors, 'searchJiraIssues', 'jira');
      }

      const paginationValidation = validatePagination(startAt, maxResults);
      if (!paginationValidation.isValid) {
        return createValidationError(paginationValidation.errors, 'searchJiraIssues', 'jira');
      }

      const search = await this._jiraSearchJqlWithStartAtShim({
        jql: jqlValidation.sanitizedValue,
        maxResults: paginationValidation.sanitizedValue?.maxResults ?? 50,
        startAt: paginationValidation.sanitizedValue?.startAt ?? 0,
        fields,
        nextPageToken,
      });
      if (!search.ok) return search.result;

      const count = await this._jiraSearchCount(jqlValidation.sanitizedValue, search);

      const issues = (search.issues || []).map((issue: JiraIssue) => ({
        id: issue.id,
        key: issue.key,
        webUrl: `${this.client.defaults.baseURL}/browse/${issue.key}`,
        fields: {
          summary: issue.fields.summary,
          status: issue.fields.status?.name,
          priority: issue.fields.priority?.name,
          issueType: issue.fields.issuetype?.name,
          assignee: issue.fields.assignee?.displayName,
          created: issue.fields.created,
          updated: issue.fields.updated,
        },
      }));

      const resultData = {
        totalResults: count.ok ? count.count : issues.length,
        startAt: paginationValidation.sanitizedValue?.startAt ?? 0,
        maxResults: paginationValidation.sanitizedValue?.maxResults ?? 50,
        nextPageToken: search.nextPageToken,
        isLast: search.isLast,
        issues,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async listJiraProjects(args: ListJiraProjectsArgs): Promise<CallToolResult> {
    try {
      const { expand = 'description,lead,issueTypes' } = args;

      const response = await this.client.get(`${this.apiPath}/project`, {
        params: { expand },
      });
      if (this._statusCode(response) >= 400)
        return this._errorResultFromResolvedResponse('List Jira projects', response);

      const projects = (response.data ?? []).map((project: JiraProject) => ({
        id: project.id,
        key: project.key,
        name: project.name,
        description: project.description,
        projectType: project.projectTypeKey,
        lead: project.lead?.displayName,
        webUrl: `${this.client.defaults.baseURL}/projects/${project.key}`,
        issueTypes: project.issueTypes?.map((it) => ({
          name: it.name,
          description: it.description,
        })),
      }));

      const resultData = {
        totalProjects: projects.length,
        projects,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async createJiraIssue(args: CreateJiraIssueArgs): Promise<CallToolResult> {
    try {
      const {
        projectKey,
        issueType,
        summary,
        description,
        priority,
        assignee,
        labels,
        components,
        customFields,
      } = args;

      const projectKeyValidation = validateString(projectKey, 'projectKey', {
        required: true,
        pattern: /^[A-Z][A-Z0-9_]*$/,
      });
      if (!projectKeyValidation.isValid)
        return createValidationError(projectKeyValidation.errors, 'createJiraIssue', 'jira');

      const issueTypeValidation = validateString(issueType, 'issueType', { required: true });
      if (!issueTypeValidation.isValid)
        return createValidationError(issueTypeValidation.errors, 'createJiraIssue', 'jira');

      const summaryValidation = validateString(summary, 'summary', {
        required: true,
        maxLength: 255,
      });
      if (!summaryValidation.isValid)
        return createValidationError(summaryValidation.errors, 'createJiraIssue', 'jira');

      const issueData: JiraIssueCreatePayload = {
        fields: {
          project: { key: projectKeyValidation.sanitizedValue ?? '' },
          issuetype: { name: issueTypeValidation.sanitizedValue ?? '' },
          summary: summaryValidation.sanitizedValue ?? '',
        },
      };

      if (description) {
        const descriptionValidation = validateString(description, 'description', {
          maxLength: 32767,
        });
        if (!descriptionValidation.isValid)
          return createValidationError(descriptionValidation.errors, 'createJiraIssue', 'jira');
        issueData.fields.description = this.isServer
          ? descriptionValidation.sanitizedValue
          : {
              type: 'doc',
              version: 1,
              content: [
                {
                  type: 'paragraph',
                  content: [
                    {
                      type: 'text',
                      text: descriptionValidation.sanitizedValue,
                    },
                  ],
                },
              ],
            };
      }

      if (priority) {
        const priorityValidation = validateString(priority, 'priority');
        if (!priorityValidation.isValid)
          return createValidationError(priorityValidation.errors, 'createJiraIssue', 'jira');
        issueData.fields.priority = { name: priorityValidation.sanitizedValue };
      }

      if (assignee) {
        const assigneeValidation = validateString(assignee, 'assignee');
        if (!assigneeValidation.isValid)
          return createValidationError(assigneeValidation.errors, 'createJiraIssue', 'jira');
        issueData.fields.assignee = this.isServer
          ? { name: assigneeValidation.sanitizedValue }
          : { accountId: assigneeValidation.sanitizedValue };
      }

      if (labels && labels.length > 0) {
        issueData.fields.labels = labels;
      }

      if (components && components.length > 0) {
        issueData.fields.components = components.map((name) => ({ name }));
      }

      if (customFields) {
        Object.assign(issueData.fields, customFields);
      }

      const response = await this.client.post(`${this.apiPath}/issue`, issueData);
      if (this._statusCode(response) >= 400)
        return this._errorResultFromResolvedResponse('Create Jira issue', response);

      const result = {
        id: response.data.id,
        key: response.data.key,
        self: response.data.self,
        webUrl: `${this.client.defaults.baseURL}/browse/${response.data.key}`,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async addJiraComment(args: AddJiraCommentArgs): Promise<CallToolResult> {
    try {
      const { issueKey, body, visibility } = args;

      const issueKeyValidation = validateString(issueKey, 'issueKey', {
        required: true,
        pattern: /^[A-Z][A-Z0-9_]*-[0-9]+$/,
      });
      if (!issueKeyValidation.isValid)
        return createValidationError(issueKeyValidation.errors, 'addJiraComment', 'jira');

      const bodyValidation = validateString(body, 'body', { required: true, maxLength: 32767 });
      if (!bodyValidation.isValid)
        return createValidationError(bodyValidation.errors, 'addJiraComment', 'jira');

      const commentData: JiraCommentPayload = {
        body: this.isServer
          ? bodyValidation.sanitizedValue
          : {
              type: 'doc',
              version: 1,
              content: [
                {
                  type: 'paragraph',
                  content: [
                    {
                      type: 'text',
                      text: bodyValidation.sanitizedValue,
                    },
                  ],
                },
              ],
            },
      };

      if (visibility) {
        commentData.visibility = visibility;
      }

      const response = await this.client.post(
        `${this.apiPath}/issue/${issueKey}/comment`,
        commentData
      );
      if (this._statusCode(response) >= 400)
        return this._errorResultFromResolvedResponse('Add Jira comment', response);

      const result = {
        id: response.data.id,
        created: response.data.created,
        author: response.data.author?.displayName,
        body,
        issueKey,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async getJiraCurrentUser(): Promise<CallToolResult> {
    try {
      const user = await this._getCurrentUser();
      if (this.isServer) {
        return {
          content: [{ type: 'text', text: JSON.stringify(this._serverUserProfile(user), null, 2) }],
        };
      }
      const result = {
        accountId: user.accountId,
        displayName: user.displayName,
        emailAddress: user.emailAddress,
        active: user.active,
        timeZone: user.timeZone,
        accountType: user.accountType,
        avatarUrls: user.avatarUrls,
        profileUrl: `${this.client.defaults.baseURL}/people/${user.accountId}`,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async listJiraBoards(args: ListJiraBoardsArgs): Promise<CallToolResult> {
    try {
      const { projectKeyOrId, type, startAt = 0, maxResults = 50 } = args;

      const paginationValidation = validatePagination(startAt, maxResults);
      if (!paginationValidation.isValid)
        return createValidationError(paginationValidation.errors, 'listJiraBoards', 'jira');

      const params: Record<string, unknown> = {
        startAt: paginationValidation.sanitizedValue?.startAt ?? 0,
        maxResults: paginationValidation.sanitizedValue?.maxResults ?? 50,
      };

      if (projectKeyOrId) {
        const projectKeyValidation = validateString(projectKeyOrId, 'projectKeyOrId');
        if (!projectKeyValidation.isValid)
          return createValidationError(projectKeyValidation.errors, 'listJiraBoards', 'jira');
        params.projectKeyOrId = projectKeyValidation.sanitizedValue;
      }

      if (type) {
        params.type = type;
      }

      const response = await this.client.get('/rest/agile/1.0/board', { params });
      if (this._statusCode(response) >= 400)
        return this._errorResultFromResolvedResponse('List Jira boards', response);

      const boards = (response.data.values ?? []).map((board: JiraBoard) => ({
        id: board.id,
        name: board.name,
        type: board.type,
        projectKey: board.location?.projectKey,
        projectName: board.location?.projectName,
        webUrl: `${this.client.defaults.baseURL}/secure/RapidBoard.jspa?rapidView=${board.id}`,
      }));

      const resultData = {
        totalBoards: this.isServer ? response.data.total : (response.data.total ?? boards.length),
        startAt: response.data.startAt,
        maxResults: response.data.maxResults,
        ...(this.isServer ? { isLast: response.data.isLast, pageCount: boards.length } : {}),
        boards,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async listJiraSprints(args: ListJiraSprintsArgs): Promise<CallToolResult> {
    try {
      const { boardId, state, startAt = 0, maxResults = 50 } = args;

      const boardIdValidation = validateNumber(boardId, 'boardId', {
        required: true,
        integer: true,
      });
      if (!boardIdValidation.isValid)
        return createValidationError(boardIdValidation.errors, 'listJiraSprints', 'jira');

      const paginationValidation = validatePagination(startAt, maxResults);
      if (!paginationValidation.isValid)
        return createValidationError(paginationValidation.errors, 'listJiraSprints', 'jira');

      const params: Record<string, unknown> = {
        startAt: paginationValidation.sanitizedValue?.startAt ?? 0,
        maxResults: paginationValidation.sanitizedValue?.maxResults ?? 50,
      };

      if (state) {
        const stateValidation = validateEnum(state, 'state', ['future', 'active', 'closed']);
        if (!stateValidation.isValid)
          return createValidationError(stateValidation.errors, 'listJiraSprints', 'jira');
        params.state = stateValidation.sanitizedValue;
      }

      const response = await this.client.get(
        `/rest/agile/1.0/board/${boardIdValidation.sanitizedValue}/sprint`,
        { params }
      );
      if (this._statusCode(response) >= 400)
        return this._errorResultFromResolvedResponse('List Jira sprints', response);

      const sprints = (response.data.values ?? []).map((sprint: JiraSprint) => ({
        id: sprint.id,
        name: sprint.name,
        state: sprint.state,
        startDate: sprint.startDate,
        endDate: sprint.endDate,
        completeDate: sprint.completeDate,
        goal: sprint.goal,
        originBoardId: sprint.originBoardId,
      }));

      const resultData = {
        totalSprints: this.isServer ? response.data.total : (response.data.total ?? sprints.length),
        startAt: response.data.startAt,
        maxResults: response.data.maxResults,
        ...(this.isServer ? { isLast: response.data.isLast, pageCount: sprints.length } : {}),
        boardId,
        sprints,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async getJiraSprint(args: GetJiraSprintArgs): Promise<CallToolResult> {
    try {
      const { sprintId } = args;

      const sprintIdValidation = validateNumber(sprintId, 'sprintId', {
        required: true,
        integer: true,
      });
      if (!sprintIdValidation.isValid)
        return createValidationError(sprintIdValidation.errors, 'getJiraSprint', 'jira');

      const response = await this.client.get(
        `/rest/agile/1.0/sprint/${sprintIdValidation.sanitizedValue}`
      );
      if (this._statusCode(response) >= 400)
        return this._errorResultFromResolvedResponse('Get Jira sprint', response);

      const sprint: JiraSprint = response.data;
      const result: Record<string, unknown> = {
        id: sprint.id,
        name: sprint.name,
        state: sprint.state,
        startDate: sprint.startDate,
        endDate: sprint.endDate,
        completeDate: sprint.completeDate,
        goal: sprint.goal,
        originBoardId: sprint.originBoardId,
        webUrl: sprint.originBoardId
          ? `${this.client.defaults.baseURL}/secure/RapidBoard.jspa?rapidView=${sprint.originBoardId}&view=planning&selectedIssue=none&sprint=${sprint.id}`
          : undefined,
      };

      try {
        const issuesResponse = await this.client.get(`/rest/agile/1.0/sprint/${sprintId}/issue`, {
          params: { maxResults: 100 },
        });
        if (this.isServer && this._statusCode(issuesResponse) >= 400)
          return this._errorResultFromResolvedResponse('Get Jira sprint issues', issuesResponse);
        if (
          this.isServer &&
          (typeof issuesResponse.data?.total !== 'number' ||
            !Array.isArray(issuesResponse.data?.issues))
        ) {
          return {
            content: [
              {
                type: 'text',
                text: 'Jira Server sprint issues returned an invalid pagination response.',
              },
            ],
            isError: true,
          };
        }

        result.issueCount = issuesResponse.data.total ?? 0;
        if (this.isServer) {
          result.issuesTruncated = issuesResponse.data.issues.length < issuesResponse.data.total;
        }
        result.issues = (issuesResponse.data.issues ?? []).map(
          (issue: {
            key: string;
            fields: {
              summary: string;
              status?: { name?: string };
              assignee?: { displayName?: string };
            };
          }) => ({
            key: issue.key,
            summary: issue.fields.summary,
            status: issue.fields.status?.name,
            assignee: issue.fields.assignee?.displayName,
          })
        );
      } catch (issuesError) {
        if (this.isServer) {
          return { content: [{ type: 'text', text: formatApiError(issuesError) }], isError: true };
        }
        // If we can't get issues, continue without them
        Logger.error('Failed to get sprint issues', { error: issuesError as Error });
      }

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async getMyTasksInCurrentSprint(args: GetMyTasksInCurrentSprintArgs): Promise<CallToolResult> {
    try {
      if (this.isServer && args.boardId !== undefined) {
        return {
          content: [
            {
              type: 'text',
              text: 'Filtering current sprint issues by board is not supported on Jira Server; use projectKey or JQL instead.',
            },
          ],
          isError: true,
        };
      }
      // First get the current user
      const currentUser = await this._getCurrentUser();

      let jql = this.isServer
        ? 'assignee = currentUser() AND sprint in openSprints()'
        : `assignee = "${currentUser.accountId}" AND sprint in openSprints()`;

      if (args.projectKey) {
        const projectKeyValidation = validateString(args.projectKey, 'projectKey', {
          pattern: /^[A-Z][A-Z0-9_]*$/,
        });
        if (!projectKeyValidation.isValid)
          return createValidationError(
            projectKeyValidation.errors,
            'getMyTasksInCurrentSprint',
            'jira'
          );
        jql = `project = ${projectKeyValidation.sanitizedValue} AND ${jql}`;
      }

      // If a specific board is provided, we can get more specific sprint info
      let sprintInfo = null;
      if (args.boardId) {
        const boardIdValidation = validateNumber(args.boardId, 'boardId', { integer: true });
        if (!boardIdValidation.isValid)
          return createValidationError(
            boardIdValidation.errors,
            'getMyTasksInCurrentSprint',
            'jira'
          );
        try {
          const sprintResponse = await this.client.get(
            `/rest/agile/1.0/board/${boardIdValidation.sanitizedValue}/sprint`,
            {
              params: { state: 'active' },
            }
          );

          if (sprintResponse.data.values && sprintResponse.data.values.length > 0) {
            const activeSprint = sprintResponse.data.values[0];
            sprintInfo = {
              id: activeSprint.id,
              name: activeSprint.name,
              startDate: activeSprint.startDate,
              endDate: activeSprint.endDate,
            };
          }
        } catch (sprintError) {
          // Continue without sprint info
          Logger.error('Failed to get sprint info', { error: sprintError as Error });
        }
      }

      // Search for issues
      const search = await this._jiraSearchJqlWithStartAtShim({
        jql,
        maxResults: args.maxResults ?? 100,
        startAt: args.startAt ?? 0,
        fields: this.isServer
          ? 'summary,status,priority,issuetype,created,updated,description,components,labels'
          : 'summary,status,priority,issuetype,created,updated,description,components,labels,sprint',
      });
      if (!search.ok) return search.result;

      const count = await this._jiraSearchCount(jql, search);

      const issues = (search.issues || []).map((issue: JiraIssue) => ({
        key: issue.key,
        summary: issue.fields.summary,
        status: issue.fields.status?.name,
        priority: issue.fields.priority?.name,
        issueType: issue.fields.issuetype?.name,
        created: issue.fields.created,
        updated: issue.fields.updated,
        webUrl: `${this.client.defaults.baseURL}/browse/${issue.key}`,
        sprint: issue.fields.sprint?.name,
      }));

      const resultData = {
        currentUser: currentUser.displayName,
        activeSprint: sprintInfo,
        totalIssues: count.ok ? count.count : issues.length,
        ...(this.isServer
          ? { startAt: args.startAt ?? 0, maxResults: args.maxResults ?? 100 }
          : {}),
        nextPageToken: search.nextPageToken,
        isLast: search.isLast,
        issues,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async getMyOpenIssues(args: GetMyOpenIssuesArgs): Promise<CallToolResult> {
    try {
      const { projectKeys, maxResults = 50, startAt = 0 } = args;

      // First get the current user
      const currentUser = await this._getCurrentUser();

      let jql = this.isServer
        ? 'assignee = currentUser() AND resolution = Unresolved'
        : `assignee = "${currentUser.accountId}" AND resolution = Unresolved`;

      if (projectKeys && projectKeys.length > 0) {
        const projectKeysValidation = validateStringArray(projectKeys, 'projectKeys', {
          pattern: /^[A-Z][A-Z0-9_]*$/,
        });
        if (!projectKeysValidation.isValid)
          return createValidationError(projectKeysValidation.errors, 'getMyOpenIssues', 'jira');
        const projectFilter = (projectKeysValidation.sanitizedValue ?? [])
          .map((key: string) => `"${key}"`)
          .join(', ');
        jql = `project in (${projectFilter}) AND ${jql}`;
      }

      jql += ' ORDER BY priority DESC, updated DESC';

      const search = await this._jiraSearchJqlWithStartAtShim({
        jql,
        maxResults: Math.min(maxResults, 100),
        startAt,
        fields:
          'summary,status,priority,issuetype,created,updated,project,components,labels,duedate',
      });
      if (!search.ok) return search.result;

      const count = await this._jiraSearchCount(jql, search);

      const issues = (search.issues || []).map((issue: JiraIssue) => ({
        key: issue.key,
        summary: issue.fields.summary,
        status: issue.fields.status?.name,
        priority: issue.fields.priority?.name,
        issueType: issue.fields.issuetype?.name,
        project: issue.fields.project?.key,
        created: issue.fields.created,
        updated: issue.fields.updated,
        dueDate: issue.fields.duedate,
        webUrl: `${this.client.defaults.baseURL}/browse/${issue.key}`,
        labels: issue.fields.labels,
        components: issue.fields.components?.map((c: { name?: string }) => c.name),
      }));

      // Group issues by status
      const issuesByStatus: Record<string, typeof issues> = {};
      issues.forEach((issue) => {
        const statusKey = issue.status ?? 'undefined';
        if (!issuesByStatus[statusKey]) {
          issuesByStatus[statusKey] = [];
        }
        issuesByStatus[statusKey].push(issue);
      });

      const resultData = {
        currentUser: currentUser.displayName,
        totalOpenIssues: count.ok ? count.count : issues.length,
        ...(this.isServer ? { startAt, maxResults: Math.min(maxResults, 100) } : {}),
        nextPageToken: search.nextPageToken,
        isLast: search.isLast,
        issuesByStatus,
        allIssues: issues,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  private _serverUserProfile(user: JiraUser): Record<string, unknown> {
    return {
      username: user.name,
      key: user.key,
      displayName: user.displayName,
      emailAddress: user.emailAddress,
      active: user.active,
      timeZone: user.timeZone,
      avatarUrls: user.avatarUrls,
      profileUrl: user.name
        ? `${this.client.defaults.baseURL}/secure/ViewProfile.jspa?name=${encodeURIComponent(user.name)}`
        : undefined,
    };
  }

  async getJiraUser(args: GetJiraUserArgs): Promise<CallToolResult> {
    try {
      const { username, userKey, accountId, email } = args;
      if (this.isServer) {
        if (accountId || email || !!username === !!userKey) {
          return {
            content: [
              {
                type: 'text',
                text: 'Jira Server user lookup requires exactly one username or userKey; accountId and email are not supported.',
              },
            ],
            isError: true,
          };
        }
        const identifier = username ?? userKey;
        const validation = validateString(identifier, username ? 'username' : 'userKey', {
          required: true,
          maxLength: 255,
        });
        if (!validation.isValid)
          return createValidationError(validation.errors, 'getJiraUser', 'jira');
        const response = await this.client.get('/rest/api/2/user', {
          params: username
            ? { username: validation.sanitizedValue }
            : { key: validation.sanitizedValue },
        });
        if (this._statusCode(response) >= 400)
          return this._errorResultFromResolvedResponse('Get Jira user', response);
        const user: JiraUser = response.data;
        if (!user || (!user.name && !user.key)) {
          return {
            content: [
              { type: 'text', text: 'Jira Server returned a user without a username or key.' },
            ],
            isError: true,
          };
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ...this._serverUserProfile(user), source: 'api' }, null, 2),
            },
          ],
        };
      }
      if (userKey) {
        return {
          content: [
            {
              type: 'text',
              text: 'userKey is supported only on Jira Server; use accountId on Cloud.',
            },
          ],
          isError: true,
        };
      }
      const cache = getUserCache();

      // Try cache first
      let cacheKey: string;
      try {
        cacheKey = createCacheKey({ username, accountId, email });
        const cachedUser = cache.get(cacheKey);
        if (cachedUser) {
          const result = {
            accountId: cachedUser.accountId,
            displayName: cachedUser.displayName,
            emailAddress: cachedUser.emailAddress,
            active: cachedUser.active,
            timeZone: cachedUser.timeZone,
            accountType: cachedUser.accountType,
            avatarUrls: cachedUser.avatarUrls,
            profileUrl: `${this.client.defaults.baseURL}/people/${cachedUser.accountId}`,
            source: 'cache',
          };

          return {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          };
        }
      } catch {
        // Invalid cache key, proceed with API lookup
      }

      // Prioritize accountId lookup (most secure)
      let user: JiraUser | null = null;

      if (accountId) {
        try {
          const validatedAccountId = validateAccountId(accountId);
          const response = await this.client.get(`/rest/api/3/user`, {
            params: { accountId: validatedAccountId },
          });
          const status = this._statusCode(response);
          if (status >= 400 && status !== 404)
            return this._errorResultFromResolvedResponse('Get Jira user', response);
          if (status !== 404) user = response.data;
        } catch (error) {
          if (!isAxiosError(error) || error.response?.status !== 404) throw error;
        }
      }

      // Fallback to username search with strict matching (deprecated - warn user)
      if (!user && username) {
        try {
          const response = await this.client.get('/rest/api/3/user/search', {
            params: { query: escapeJqlString(username), maxResults: 10 },
          });
          const status = this._statusCode(response);
          if (status >= 400 && status !== 404)
            return this._errorResultFromResolvedResponse('Search Jira users', response);

          if (status !== 404 && response.data && response.data.length > 0) {
            // Strict matching: find exact match by displayName or accountId
            user =
              response.data.find(
                (u: JiraUser) => u.displayName === username || u.accountId === username
              ) ?? null;

            // Warn about deprecated username usage
            if (user) {
              Logger.warn(
                `Warning: Username lookup is deprecated. Use accountId '${user.accountId}' instead.`
              );
            }
          }
        } catch (error) {
          if (!isAxiosError(error) || error.response?.status !== 404) throw error;
        }
      }

      // Email search removed for privacy reasons - accountId should be used instead
      if (!user && email) {
        return {
          content: [
            {
              type: 'text',
              text: 'Email-based user lookup has been disabled for privacy reasons. Please use accountId instead.',
            },
          ],
          isError: true,
        };
      }

      if (!user) {
        const identifier = accountId ?? username ?? email ?? 'unknown';
        return createUserNotFoundError(identifier, 'jira');
      }

      // Cache the user data for future lookups
      const cachedUserData: Omit<CachedUser, 'cachedAt'> = {
        accountId: user.accountId,
        displayName: user.displayName,
        emailAddress: user.emailAddress,
        active: user.active,
        timeZone: user.timeZone,
        accountType: user.accountType,
        avatarUrls: user.avatarUrls,
      };
      cache.set(cachedUserData);

      const result = {
        ...cachedUserData,
        profileUrl: `${this.client.defaults.baseURL}/people/${user.accountId}`,
        source: 'api',
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    } catch (error) {
      return createEnhancedError(error, {
        operation: 'get user profile',
        component: 'jira',
        userInput: {
          username: args.username,
          accountId: args.accountId,
          email: args.email,
        },
        suggestions: [
          'Verify the user identifier is correct',
          'Use accountId for best performance and security',
          'Check that the user exists in your Atlassian instance',
        ],
      });
    }
  }

  /**
   * Resolve user accountId: use the provided accountId, or look it up by username.
   * Returns { accountId } on success, or { error } as a CallToolResult.
   */
  private async resolveUserAccountId(
    accountId: string | undefined,
    username: string | undefined,
    errorMessage: string,
    userKey?: string
  ): Promise<{ accountId: string } | { error: CallToolResult }> {
    if (this.isServer) {
      const userResult = await this.getJiraUser({ accountId, username, userKey });
      if (userResult.isError) return { error: userResult };
      const { text } = userResult.content[0] as { text: string };
      const user = JSON.parse(text) as { username?: string; key?: string };
      const identifier = user.username ?? user.key;
      if (!identifier) {
        return {
          error: {
            content: [{ type: 'text', text: 'Jira Server user has no username or key.' }],
            isError: true,
          },
        };
      }
      return { accountId: identifier };
    }
    if (userKey) {
      return {
        error: {
          content: [
            {
              type: 'text',
              text: 'userKey is supported only on Jira Server; use accountId on Cloud.',
            },
          ],
          isError: true,
        },
      };
    }
    let resolved = accountId;
    if (!resolved && username) {
      const userResult = await this.getJiraUser({ username });
      if (userResult.isError) {
        return { error: userResult };
      }
      const { text } = userResult.content[0] as { text: string };
      const userData = JSON.parse(text) as { accountId?: string };
      resolved = userData.accountId;
    }
    if (!resolved) {
      return {
        error: {
          content: [{ type: 'text', text: errorMessage }],
          isError: true,
        },
      };
    }
    return { accountId: resolved };
  }

  async searchJiraIssuesByUser(args: SearchJiraIssuesByUserArgs): Promise<CallToolResult> {
    try {
      const {
        username,
        userKey,
        accountId,
        searchType,
        projectKeys,
        status,
        issueType,
        maxResults = 50,
        startAt = 0,
        nextPageToken,
      } = args;

      // Resolve user accountId if not provided
      const resolvedUser = await this.resolveUserAccountId(
        accountId,
        username,
        'User account ID or username is required',
        userKey
      );
      if ('error' in resolvedUser) return resolvedUser.error;
      const userAccountId = resolvedUser.accountId;

      // Validate and sanitize inputs
      const validatedAccountId = this.isServer ? userAccountId : validateAccountId(userAccountId);
      const jqlBuilder = new JqlBuilder();

      // Build JQL query based on search type using secure builder
      if (searchType === 'assignee') {
        jqlBuilder.equals('assignee', validatedAccountId);
      } else if (searchType === 'reporter') {
        jqlBuilder.equals('reporter', validatedAccountId);
      } else if (searchType === 'creator') {
        jqlBuilder.equals('creator', validatedAccountId);
      } else if (searchType === 'watcher') {
        jqlBuilder.equals('watcher', validatedAccountId);
      } else if (searchType === 'all') {
        jqlBuilder.orEquals(['assignee', 'reporter', 'creator', 'watcher'], validatedAccountId);
      }

      // Add project filter if specified
      if (projectKeys && projectKeys.length > 0) {
        const validatedProjectKeys = validateProjectKeys(projectKeys);
        jqlBuilder.in('project', validatedProjectKeys);
      }

      // Add status filter if specified
      if (status) {
        jqlBuilder.equals('status', status);
      }

      // Add issue type filter if specified
      if (issueType) {
        jqlBuilder.equals('issuetype', issueType);
      }

      // Build final JQL with ordering
      let jql = jqlBuilder.build();
      if (jql) {
        jql += ' ORDER BY updated DESC';
      } else {
        throw new Error('Invalid search criteria provided');
      }

      const search = await this._jiraSearchJqlWithStartAtShim({
        jql,
        maxResults: Math.min(maxResults, 100),
        startAt,
        fields: 'summary,status,priority,issuetype,assignee,reporter,created,updated,project',
        nextPageToken,
      });
      if (!search.ok) return search.result;

      const count = await this._jiraSearchCount(jql, search);

      const issues = (search.issues || []).map((issue: JiraIssue) => ({
        key: issue.key,
        summary: issue.fields.summary,
        status: issue.fields.status?.name,
        priority: issue.fields.priority?.name,
        issueType: issue.fields.issuetype?.name,
        assignee: issue.fields.assignee?.displayName,
        reporter: issue.fields.reporter?.displayName,
        project: issue.fields.project?.key,
        created: issue.fields.created,
        updated: issue.fields.updated,
        webUrl: `${this.client.defaults.baseURL}/browse/${issue.key}`,
      }));

      const resultData = {
        searchType,
        user: userAccountId,
        totalIssues: count.ok ? count.count : issues.length,
        startAt,
        maxResults: Math.min(maxResults, 100),
        nextPageToken: search.nextPageToken,
        isLast: search.isLast,
        issues,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async listUserJiraIssues(args: ListUserJiraIssuesArgs): Promise<CallToolResult> {
    try {
      const {
        username,
        userKey,
        accountId,
        role,
        projectKeys,
        startDate,
        endDate,
        maxResults = 50,
        startAt = 0,
        nextPageToken,
      } = args;

      // Validate inputs
      const userValidation = this.isServer
        ? { isValid: true, errors: [], sanitizedValue: { username, accountId } }
        : validateUserIdentification({ username, accountId });
      if (!userValidation.isValid) {
        return {
          content: [
            { type: 'text', text: `Input validation failed: ${userValidation.errors.join(', ')}` },
          ],
          isError: true,
        };
      }

      const roleValidation = validateEnum(role, 'role', ['assignee', 'reporter', 'creator'], true);
      if (!roleValidation.isValid) {
        return {
          content: [
            { type: 'text', text: `Role validation failed: ${roleValidation.errors.join(', ')}` },
          ],
          isError: true,
        };
      }

      const paginationValidation = validatePagination(startAt, maxResults);
      if (!paginationValidation.isValid) {
        return {
          content: [
            {
              type: 'text',
              text: `Pagination validation failed: ${paginationValidation.errors.join(', ')}`,
            },
          ],
          isError: true,
        };
      }

      const dateValidation = validateDateRange(startDate, endDate);
      if (!dateValidation.isValid) {
        return {
          content: [
            { type: 'text', text: `Date validation failed: ${dateValidation.errors.join(', ')}` },
          ],
          isError: true,
        };
      }

      let validatedProjectKeys: string[] | undefined;
      if (projectKeys) {
        const projectValidation = validateStringArray(projectKeys, 'projectKeys', {
          pattern: /^[A-Z0-9]{1,10}$/,
          maxItems: 20,
        });
        if (!projectValidation.isValid) {
          return {
            content: [
              {
                type: 'text',
                text: `Project keys validation failed: ${projectValidation.errors.join(', ')}`,
              },
            ],
            isError: true,
          };
        }
        validatedProjectKeys = projectValidation.sanitizedValue;
      }

      // Resolve user accountId if not provided
      const resolvedUser = await this.resolveUserAccountId(
        userValidation.sanitizedValue?.accountId,
        userValidation.sanitizedValue?.username,
        'Could not resolve user account ID',
        userKey
      );
      if ('error' in resolvedUser) return resolvedUser.error;
      const userAccountId = resolvedUser.accountId;

      // Build secure JQL query using JQL Builder
      const jqlBuilder = new JqlBuilder();
      const validatedAccountId = this.isServer ? userAccountId : validateAccountId(userAccountId);

      jqlBuilder.equals(roleValidation.sanitizedValue, validatedAccountId);

      if (validatedProjectKeys && validatedProjectKeys.length > 0) {
        jqlBuilder.in('project', validatedProjectKeys);
      }

      if (dateValidation.sanitizedValue) {
        jqlBuilder.dateRange(
          'created',
          dateValidation.sanitizedValue.startDate,
          dateValidation.sanitizedValue.endDate
        );
      }

      const jql = jqlBuilder.build() + ' ORDER BY created DESC';

      const search = await this._jiraSearchJqlWithStartAtShim({
        jql,
        maxResults: paginationValidation.sanitizedValue?.maxResults ?? 50,
        startAt: paginationValidation.sanitizedValue?.startAt ?? 0,
        fields:
          'summary,status,priority,issuetype,assignee,reporter,created,updated,project,resolution',
        nextPageToken,
      });
      if (!search.ok) return search.result;

      const count = await this._jiraSearchCount(jql, search);

      const issues = (search.issues || []).map((issue: JiraIssue) => ({
        key: issue.key,
        summary: issue.fields.summary,
        status: issue.fields.status?.name,
        priority: issue.fields.priority?.name,
        issueType: issue.fields.issuetype?.name,
        assignee: issue.fields.assignee?.displayName,
        reporter: issue.fields.reporter?.displayName,
        project: issue.fields.project?.key,
        resolution: issue.fields.resolution?.name,
        created: issue.fields.created,
        updated: issue.fields.updated,
        webUrl: `${this.client.defaults.baseURL}/browse/${issue.key}`,
      }));

      const resultData = {
        role,
        user: userAccountId,
        dateRange: {
          start: startDate ?? 'unlimited',
          end: endDate ?? 'unlimited',
        },
        totalIssues: count.ok ? count.count : issues.length,
        startAt: paginationValidation.sanitizedValue?.startAt ?? 0,
        maxResults: paginationValidation.sanitizedValue?.maxResults ?? 50,
        nextPageToken: search.nextPageToken,
        isLast: search.isLast,
        issues,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async getUserJiraActivity(args: GetUserJiraActivityArgs): Promise<CallToolResult> {
    if (this.isServer) {
      return {
        content: [
          {
            type: 'text',
            text: 'User activity history is not implemented for Jira Server: complete activity cannot be determined from the issue search response.',
          },
        ],
        isError: true,
      };
    }
    if (args.userKey) {
      return {
        content: [
          {
            type: 'text',
            text: 'userKey is supported only on Jira Server; use accountId on Cloud.',
          },
        ],
        isError: true,
      };
    }
    try {
      const {
        username,
        accountId,
        activityType = 'all',
        projectKeys,
        days = 30,
        maxResults = 50,
        startAt = 0,
        nextPageToken,
      } = args;

      const userValidation = validateUserIdentification({ username, accountId });
      if (!userValidation.isValid)
        return createValidationError(userValidation.errors, 'getUserJiraActivity', 'jira');

      const paginationValidation = validatePagination(startAt, maxResults);
      if (!paginationValidation.isValid)
        return createValidationError(paginationValidation.errors, 'getUserJiraActivity', 'jira');

      // Resolve user accountId if not provided
      const resolvedUser = await this.resolveUserAccountId(
        userValidation.sanitizedValue?.accountId,
        userValidation.sanitizedValue?.username,
        'User account ID or username is required'
      );
      if ('error' in resolvedUser) return resolvedUser.error;
      const userAccountId = resolvedUser.accountId;

      // Calculate date range for activity
      const endDate = new Date();
      const startDate = new Date();
      startDate.setDate(startDate.getDate() - days);

      // Build JQL query for recent activity
      let jql = `(assignee = "${userAccountId}" OR reporter = "${userAccountId}" OR creator = "${userAccountId}")`;
      jql += ` AND updated >= -${days}d`;

      if (projectKeys && projectKeys.length > 0) {
        const projectFilter = projectKeys.map((key) => `"${key}"`).join(', ');
        jql = `project in (${projectFilter}) AND ${jql}`;
      }

      jql += ' ORDER BY updated DESC';

      const search = await this._jiraSearchJqlWithStartAtShim({
        jql,
        maxResults: Math.min(maxResults, 100),
        startAt,
        fields:
          'summary,status,priority,issuetype,assignee,reporter,created,updated,project,comment,worklog',
        expand: 'changelog',
        nextPageToken,
      });
      if (!search.ok) return search.result;

      // Process issues and extract activity
      const activity: Record<string, unknown>[] = [];

      for (const issue of search.issues || []) {
        // Add issue updates
        if (issue.fields.updated) {
          const updatedDate = new Date(issue.fields.updated);
          if (updatedDate >= startDate) {
            activity.push({
              type: 'issue_updated',
              issueKey: issue.key,
              summary: issue.fields.summary,
              date: issue.fields.updated,
              project: issue.fields.project?.key,
            });
          }
        }

        // Add comments if requested
        if (
          (activityType === 'comments' || activityType === 'all') &&
          issue.fields.comment?.comments
        ) {
          for (const comment of issue.fields.comment.comments) {
            if (comment.author?.accountId === userAccountId) {
              const commentDate = new Date(comment.created ?? 0);
              if (commentDate >= startDate) {
                activity.push({
                  type: 'comment',
                  issueKey: issue.key,
                  date: comment.created,
                  body:
                    typeof comment.body === 'string'
                      ? comment.body
                      : (comment.body?.content?.[0]?.content?.[0]?.text ?? ''),
                });
              }
            }
          }
        }

        // Add transitions if requested
        if (
          (activityType === 'transitions' || activityType === 'all') &&
          issue.changelog?.histories
        ) {
          for (const history of issue.changelog.histories) {
            if (history.author?.accountId === userAccountId) {
              const changeDate = new Date(history.created);
              if (changeDate >= startDate) {
                for (const item of history.items) {
                  if (item.field === 'status') {
                    activity.push({
                      type: 'status_change',
                      issueKey: issue.key,
                      date: history.created,
                      from: item.fromString,
                      to: item.toString,
                    });
                  }
                }
              }
            }
          }
        }
      }

      // Sort activity by date
      activity.sort(
        (a, b) => new Date(String(b.date ?? 0)).getTime() - new Date(String(a.date ?? 0)).getTime()
      );

      const resultData = {
        user: userAccountId,
        activityType,
        nextPageToken: search.nextPageToken,
        isLast: search.isLast,
        dateRange: {
          start: startDate.toISOString(),
          end: endDate.toISOString(),
          days,
        },
        totalActivities: activity.length,
        activities: activity.slice(0, maxResults),
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: formatApiError(error) }],
        isError: true,
      };
    }
  }

  async getUserJiraWorklog(args: GetUserJiraWorklogArgs): Promise<CallToolResult> {
    if (this.isServer) {
      return {
        content: [
          {
            type: 'text',
            text: 'User time tracking is not implemented for Jira Server: complete worklogs cannot be determined from the issue search response.',
          },
        ],
        isError: true,
      };
    }
    if (args.userKey) {
      return {
        content: [
          {
            type: 'text',
            text: 'userKey is supported only on Jira Server; use accountId on Cloud.',
          },
        ],
        isError: true,
      };
    }
    try {
      const {
        username,
        accountId,
        startDate,
        endDate,
        projectKeys,
        maxResults = 50,
        startAt = 0,
        nextPageToken,
      } = args;

      // Validate inputs
      const userValidation = validateUserIdentification({ username, accountId });
      if (!userValidation.isValid) {
        return {
          content: [
            { type: 'text', text: `Input validation failed: ${userValidation.errors.join(', ')}` },
          ],
          isError: true,
        };
      }

      const paginationValidation = validatePagination(startAt, maxResults);
      if (!paginationValidation.isValid) {
        return {
          content: [
            {
              type: 'text',
              text: `Pagination validation failed: ${paginationValidation.errors.join(', ')}`,
            },
          ],
          isError: true,
        };
      }

      const dateValidation = validateDateRange(startDate, endDate);
      if (!dateValidation.isValid) {
        return {
          content: [
            { type: 'text', text: `Date validation failed: ${dateValidation.errors.join(', ')}` },
          ],
          isError: true,
        };
      }

      let validatedProjectKeys: string[] | undefined;
      if (projectKeys) {
        const projectValidation = validateStringArray(projectKeys, 'projectKeys', {
          pattern: /^[A-Z0-9]{1,10}$/,
          maxItems: 20,
        });
        if (!projectValidation.isValid) {
          return {
            content: [
              {
                type: 'text',
                text: `Project keys validation failed: ${projectValidation.errors.join(', ')}`,
              },
            ],
            isError: true,
          };
        }
        validatedProjectKeys = projectValidation.sanitizedValue;
      }

      // Resolve user accountId if not provided (getJiraUser caches internally)
      const resolvedUser = await this.resolveUserAccountId(
        userValidation.sanitizedValue?.accountId,
        userValidation.sanitizedValue?.username,
        'Could not resolve user account ID'
      );
      if ('error' in resolvedUser) return resolvedUser.error;
      const userAccountId = resolvedUser.accountId;

      // Build secure JQL query using JQL Builder
      const jqlBuilder = new JqlBuilder();
      const validatedAccountId = validateAccountId(userAccountId);

      jqlBuilder.equals('worklogAuthor', validatedAccountId);

      if (validatedProjectKeys && validatedProjectKeys.length > 0) {
        jqlBuilder.in('project', validatedProjectKeys);
      }

      // Add date filtering for worklog dates (optimized for performance)
      if (dateValidation.sanitizedValue) {
        if (dateValidation.sanitizedValue.startDate) {
          jqlBuilder.raw(`worklogDate >= "${dateValidation.sanitizedValue.startDate}"`);
        }
        if (dateValidation.sanitizedValue.endDate) {
          jqlBuilder.raw(`worklogDate <= "${dateValidation.sanitizedValue.endDate}"`);
        }
      }

      const jql = jqlBuilder.build();

      // Use batch API call with worklog expansion for optimal performance
      const search = await this._jiraSearchJqlWithStartAtShim({
        jql,
        maxResults: paginationValidation.sanitizedValue?.maxResults ?? 50,
        startAt: paginationValidation.sanitizedValue?.startAt ?? 0,
        fields: 'summary,project,worklog',
        expand: 'worklog', // Efficient batch loading of worklogs
        nextPageToken,
      });
      if (!search.ok) return search.result;

      const worklogs: WorklogEntry[] = [];
      let totalTimeSpent = 0;

      for (const issue of search.issues || []) {
        if (issue.fields.worklog?.worklogs) {
          for (const worklog of issue.fields.worklog.worklogs) {
            if (worklog.author?.accountId === userAccountId) {
              const worklogEntry: WorklogEntry = {
                issueKey: issue.key,
                summary: issue.fields.summary ?? 'No summary',
                project: issue.fields.project?.key ?? 'Unknown',
                started: worklog.started ?? '',
                timeSpent: worklog.timeSpent ?? '',
                timeSpentSeconds: worklog.timeSpentSeconds ?? 0,
                comment:
                  typeof worklog.comment === 'string'
                    ? worklog.comment
                    : (worklog.comment?.content?.[0]?.content?.[0]?.text ?? ''),
                created: worklog.created ?? '',
                updated: worklog.updated ?? '',
              };
              worklogs.push(worklogEntry);
              totalTimeSpent += worklog.timeSpentSeconds ?? 0;
            }
          }
        }
      }

      // Sort worklogs by date
      worklogs.sort((a, b) => new Date(b.started).getTime() - new Date(a.started).getTime());

      const resultData: UserJiraWorklogResponse & { nextPageToken?: string; isLast?: boolean } = {
        user: userAccountId,
        dateRange: {
          start: dateValidation.sanitizedValue?.startDate ?? 'unlimited',
          end: dateValidation.sanitizedValue?.endDate ?? 'unlimited',
        },
        totalWorklogs: worklogs.length,
        totalTimeSpentSeconds: totalTimeSpent,
        totalTimeSpentFormatted: formatSeconds(totalTimeSpent),
        worklogs: worklogs.slice(0, paginationValidation.sanitizedValue?.maxResults ?? 50),
        nextPageToken: search.nextPageToken,
        isLast: search.isLast,
      };

      return {
        content: [{ type: 'text', text: JSON.stringify(resultData, null, 2) }],
      };
    } catch (error) {
      return createEnhancedError(error, {
        operation: 'get user worklog',
        component: 'jira',
        userInput: { username: args.username, accountId: args.accountId },
        suggestions: [
          'Verify the user exists and has logged work',
          'Check date range is reasonable (not too large)',
          'Ensure you have permission to view worklogs',
        ],
      });
    }
  }
}
