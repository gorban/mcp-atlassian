import axios, {
  AxiosInstance,
  AxiosError,
  AxiosHeaders,
  AxiosRequestConfig,
  AxiosResponse,
} from 'axios';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { AtlassianErrorResponse } from '../types/index.js';

export type JiraDeployment = 'cloud' | 'server';

export function getJiraDeployment(): JiraDeployment {
  const configured = process.env.JIRA_DEPLOYMENT;
  const deployment = configured === '' ? 'cloud' : (configured ?? 'cloud');
  if (deployment !== 'cloud' && deployment !== 'server') {
    throw new Error('JIRA_DEPLOYMENT must be cloud or server');
  }
  return deployment;
}

function getCredentials(deployment: JiraDeployment): {
  baseURL: string;
  email: string | undefined;
  apiToken: string;
} {
  const baseURL = process.env.ATLASSIAN_BASE_URL;
  const email = process.env.ATLASSIAN_EMAIL;
  const apiToken = process.env.ATLASSIAN_API_TOKEN;

  if (!baseURL || !apiToken || (deployment === 'cloud' && !email)) {
    throw new Error('Missing required environment variables');
  }

  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    throw new Error('Invalid ATLASSIAN_BASE_URL format');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Base URL must use http or https protocol');
  }

  // Reject even empty userinfo, and never include the supplied URL in an error.
  const authority = baseURL
    .trim()
    .replace(/[\t\r\n]/g, '')
    .replace(/^[a-z][a-z\d+.-]*:[/\\]*/i, '')
    .split(/[/?#\\]/, 1)[0];
  if (url.username || url.password || authority.includes('@')) {
    throw new Error('ATLASSIAN_BASE_URL must not contain URL credentials or userinfo');
  }
  // Use the original spelling: URL normalizes shorthand and alternate IP forms.
  const explicitLoopback = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(
    baseURL
  );
  if (deployment === 'server' && url.protocol === 'http:' && !explicitLoopback) {
    throw new Error('Jira Server requires HTTPS except for explicit loopback development URLs');
  }

  // Validate email format
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (email && !emailRegex.test(email)) {
    throw new Error('Invalid ATLASSIAN_EMAIL format');
  }

  return { baseURL, email, apiToken };
}

function configureProxy(axiosConfig: AxiosRequestConfig): void {
  const proxyUrl =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;

  if (proxyUrl) {
    axiosConfig.httpsAgent = new HttpsProxyAgent(proxyUrl);
    axiosConfig.httpAgent = new HttpsProxyAgent(proxyUrl);
    axiosConfig.proxy = false;
  }
}

export function createAtlassianClient(): AxiosInstance {
  const { baseURL, email, apiToken } = getCredentials(getJiraDeployment());

  const axiosConfig: AxiosRequestConfig = {
    baseURL,
    ...(email ? { auth: { username: email, password: apiToken } } : {}),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    timeout: 30000,
    maxRedirects: 5,
    validateStatus: (status: number) => status < 500, // Don't throw for 4xx errors
  };

  configureProxy(axiosConfig);
  const client = axios.create(axiosConfig);

  // Add request interceptor to ensure proper headers for POST/PUT requests
  client.interceptors.request.use((config) => {
    if (!email) {
      throw new Error('Confluence requires ATLASSIAN_EMAIL for Cloud authentication');
    }
    if (config.method === 'post' || config.method === 'put') {
      config.headers['Content-Type'] = 'application/json';
    }
    return config;
  });

  return client;
}

// Never expose Axios' request/config objects, which contain authentication headers,
// to callers that may log errors.
class JiraRequestError extends AxiosError {
  constructor(
    readonly deployment: JiraDeployment,
    message: string,
    code: string | undefined,
    response: AxiosResponse | undefined
  ) {
    super(message, code, undefined, response ? undefined : {}, response);
  }
}

function safeJiraError(error: unknown, secrets: string[], deployment: JiraDeployment): Error {
  if (!axios.isAxiosError(error)) {
    return new Error('Jira request failed');
  }
  const redact = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return secrets.reduce((text, secret) => text.split(secret).join('[REDACTED]'), value);
    }
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [String(redact(key)), redact(item)])
      );
    }
    return value;
  };
  const response = error.response
    ? ({
        status: error.response.status,
        statusText: '',
        data: redact(error.response.data),
        headers: {},
        config: { headers: new AxiosHeaders() },
      } as AxiosResponse)
    : undefined;
  return new JiraRequestError(
    deployment,
    response ? `Request failed with status code ${response.status}` : 'Unable to reach Jira API',
    error.code,
    response
  );
}

export function createJiraClient(): AxiosInstance {
  const deployment = getJiraDeployment();
  const { baseURL, email, apiToken } = getCredentials(deployment);
  const axiosConfig: AxiosRequestConfig = {
    baseURL,
    ...(deployment === 'cloud' ? { auth: { username: email ?? '', password: apiToken } } : {}),
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(deployment === 'server' ? { Authorization: `Bearer ${apiToken}` } : {}),
    },
    timeout: 30000,
    maxRedirects: 0,
    validateStatus: (status: number) => status >= 200 && status < 300,
  };
  configureProxy(axiosConfig);
  const client = axios.create(axiosConfig);
  const secrets = [apiToken, Buffer.from(`${email ?? ''}:${apiToken}`).toString('base64')];
  client.interceptors.response.use(
    (response) => {
      const contentType = String(response.headers['content-type'] ?? '');
      if (
        /(?:^|\/)(?:html|xhtml\+xml)(?:\s*;|$)/i.test(contentType) ||
        (typeof response.data === 'string' &&
          /^\s*<(?:!doctype\s+html|html)(?:\s|>)/i.test(response.data))
      ) {
        throw new Error('Jira returned HTML instead of an API response');
      }
      return response;
    },
    (error: unknown) => Promise.reject(safeJiraError(error, secrets, deployment))
  );
  return client;
}

export function formatApiError(error: unknown): string {
  if (axios.isAxiosError(error)) {
    const axiosError = error as AxiosError<AtlassianErrorResponse>;

    if (axiosError.response) {
      const status = axiosError.response.status;
      const data = axiosError.response.data;

      switch (status) {
        case 401:
          if (axiosError instanceof JiraRequestError && axiosError.deployment === 'server') {
            return 'Authentication failed. Please check your Jira personal access token.';
          }
          return 'Authentication failed. Please check your API token and email.';
        case 403:
          return 'Access forbidden. Your API token may not have the required permissions.';
        case 404:
          if (data?.errorMessages && data.errorMessages.length > 0) {
            return `Not found: ${data.errorMessages.join(', ')}`;
          }
          return 'Resource not found. Please check the ID or key provided.';
        case 429:
          return 'Rate limit exceeded. Please try again later.';
        default:
          if (data?.message) {
            return `API Error (${status}): ${data.message}`;
          } else if (data?.errorMessages && data.errorMessages.length > 0) {
            return `API Error (${status}): ${data.errorMessages.join(', ')}`;
          } else if (data?.errors && Object.keys(data.errors).length > 0) {
            return `API Error (${status}): ${JSON.stringify(data.errors)}`;
          } else {
            return `API Error (${status}): ${axiosError.message}`;
          }
      }
    } else if (axiosError.request) {
      // Include more details about the network error
      const details = axiosError.code ? ` (${axiosError.code})` : '';
      return `Network error: Unable to reach Atlassian API${details}. ${axiosError.message}`;
    }
  }

  return error instanceof Error ? error.message : 'An unknown error occurred';
}
