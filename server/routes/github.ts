/**
 * GitHub API Routes
 * Handles GitHub OAuth, repository selection, and git operations
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { getAppDataDirectory, getSessionPaths } from '../directoryUtils';
import { writeGitHubCredentialsToEnv, reloadEnvironmentVariables } from '../utils/envWriter';

// GitHub OAuth configuration
// Users should set these in their environment or through the setup wizard
// NOTE: These are functions to read env vars dynamically AFTER .env is loaded by initializeStartup()
function getGitHubClientId(): string {
  return process.env.GITHUB_CLIENT_ID || '';
}

function getGitHubClientSecret(): string {
  return process.env.GITHUB_CLIENT_SECRET || '';
}

function getGitHubRedirectUri(): string {
  return process.env.GITHUB_REDIRECT_URI || 'http://localhost:3001/api/github/callback';
}

interface GitHubTokenData {
  access_token: string;
  token_type: string;
  scope: string;
  refresh_token?: string;
  expires_at?: number;
}

interface GitHubUser {
  login: string;
  id: number;
  avatar_url: string;
  name: string | null;
  email: string | null;
}

interface GitHubRepo {
  id: number;
  name: string;
  full_name: string;
  private: boolean;
  description: string | null;
  html_url: string;
  clone_url: string;
  ssh_url: string;
  default_branch: string;
  owner: {
    login: string;
    avatar_url: string;
  };
}

// Token storage path
function getTokenPath(): string {
  const appDataDir = getAppDataDirectory();
  return path.join(appDataDir, 'github-token.json');
}

// Save token to file
function saveToken(tokenData: GitHubTokenData): void {
  const tokenPath = getTokenPath();
  fs.writeFileSync(tokenPath, JSON.stringify(tokenData, null, 2));
  console.log('✅ GitHub token saved');
}

// Load token from file
function loadToken(): GitHubTokenData | null {
  const tokenPath = getTokenPath();
  if (!fs.existsSync(tokenPath)) {
    return null;
  }
  try {
    const data = fs.readFileSync(tokenPath, 'utf-8');
    return JSON.parse(data) as GitHubTokenData;
  } catch {
    return null;
  }
}

// Delete token file
function deleteToken(): void {
  const tokenPath = getTokenPath();
  if (fs.existsSync(tokenPath)) {
    fs.unlinkSync(tokenPath);
    console.log('✅ GitHub token deleted');
  }
}

interface GitHubEnterpriseData {
  host: string;
  access_token: string;
  login?: string;
}

// Check if GitHub is configured
function isGitHubConfigured(): boolean {
  return !!(getGitHubClientId() && getGitHubClientSecret());
}

/**
 * Normalize a GitHub or GitHub Enterprise hostname (strips protocol, trailing paths,
 * and leading `api.` on `*.ghe.com` data residency domains). Returns null if invalid.
 */
export function normalizeGitHubHost(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  let host = parsed.host.toLowerCase();
  if (host.startsWith('api.') && host.endsWith('.ghe.com') && host.split('.').length >= 4) {
    host = host.slice(4);
  }
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?$/.test(host)) {
    return null;
  }
  return host;
}

/**
 * Derive the REST API base URL for a GitHub host:
 * - github.com -> https://api.github.com
 * - *.ghe.com (GitHub Enterprise Cloud with data residency) -> https://api.<host>
 * - Self-hosted GitHub Enterprise Server -> https://<host>/api/v3
 */
export function getGitHubApiBase(host: string): string {
  const normalized = normalizeGitHubHost(host) || host.trim().toLowerCase();
  if (normalized === 'github.com' || normalized.endsWith('.ghe.com')) {
    return `https://api.${normalized}`;
  }
  return `https://${normalized}/api/v3`;
}

/**
 * Extract the hostname from an HTTPS or SSH git repository URL.
 */
export function parseHostFromRepoUrl(repoUrl: string): string | null {
  const trimmed = repoUrl.trim();
  if (!trimmed) return null;
  const scpMatch = trimmed.match(/^[^@/\s]+@([^:/\s]+):/);
  if (scpMatch) {
    return scpMatch[1].toLowerCase();
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.host ? parsed.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Build an HTTPS clone/remote URL with `x-access-token:<token>` credentials for the given host.
 */
export function buildAuthenticatedRepoUrl(repoUrl: string, host: string, token: string): string {
  const parsed = new URL(repoUrl.trim());
  if (parsed.host.toLowerCase() !== host.toLowerCase()) {
    throw new Error(`Repository host "${parsed.host}" does not match configured host "${host}"`);
  }
  parsed.username = 'x-access-token';
  parsed.password = token;
  return parsed.toString();
}

export function redactToken(text: string, token?: string | null): string {
  if (!token) return text;
  return text.split(token).join('[REDACTED]');
}

// GitHub Enterprise token storage path (separate from github.com's github-token.json)
function getEnterprisePath(): string {
  const appDataDir = getAppDataDirectory();
  return path.join(appDataDir, 'github-enterprise.json');
}

function saveEnterpriseConfig(data: GitHubEnterpriseData): void {
  const enterprisePath = getEnterprisePath();
  fs.writeFileSync(enterprisePath, JSON.stringify(data, null, 2), { mode: 0o600 });
  console.log(`✅ GitHub Enterprise config saved (${data.host})`);
}

function loadEnterpriseConfig(): GitHubEnterpriseData | null {
  const enterprisePath = getEnterprisePath();
  if (!fs.existsSync(enterprisePath)) {
    return null;
  }
  try {
    const data = JSON.parse(fs.readFileSync(enterprisePath, 'utf-8')) as Partial<GitHubEnterpriseData>;
    const host = typeof data.host === 'string' ? normalizeGitHubHost(data.host) : null;
    if (!host || typeof data.access_token !== 'string' || !data.access_token) {
      return null;
    }
    return {
      host,
      access_token: data.access_token,
      login: typeof data.login === 'string' ? data.login : undefined,
    };
  } catch {
    return null;
  }
}

function deleteEnterpriseConfig(): void {
  const enterprisePath = getEnterprisePath();
  if (fs.existsSync(enterprisePath)) {
    fs.unlinkSync(enterprisePath);
    console.log('✅ GitHub Enterprise config deleted');
  }
}

function runCommandWithStdin(
  command: string,
  args: string[],
  stdinText?: string,
  timeoutMs = 15000
): Promise<{ code: number; stdout: string; stderr: string; notFound?: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: [stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill('SIGTERM');
        resolve({ code: 124, stdout, stderr: stderr || `${command} timed out` });
      }
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: err.message, notFound: err.code === 'ENOENT' });
      }
    });

    child.on('close', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });

    if (stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(stdinText);
    }
  });
}

/**
 * Best-effort sync of Enterprise PAT into GitHub CLI (`gh`) for the Enterprise hostname only,
 * so PRs, merges, issues, and `gh api` work automatically inside Enterprise workspaces without
 * affecting github.com authentication.
 */
async function syncGhCliAuth(host: string, token: string): Promise<{ ok: boolean; warning?: string }> {
  const result = await runCommandWithStdin(
    'gh',
    ['auth', 'login', '--hostname', host, '--git-protocol', 'https', '--with-token'],
    `${token}\n`,
    15000
  );
  if (result.notFound) {
    return { ok: false, warning: 'GitHub CLI (gh) is not installed; git push/pull still work.' };
  }
  if (result.code !== 0) {
    const detail = redactToken(result.stderr.trim() || result.stdout.trim(), token);
    return {
      ok: false,
      warning: detail || `gh auth login failed for ${host}`,
    };
  }
  return { ok: true };
}

async function logoutGhCliAuth(host: string, login?: string): Promise<void> {
  const args = ['auth', 'logout', '--hostname', host];
  if (login) {
    args.push('--user', login);
  }
  await runCommandWithStdin('gh', args, undefined, 10000);
}

async function storeGitCredential(host: string, token: string): Promise<void> {
  const credFile = path.join(os.homedir(), '.git-credentials');
  const credentialInput = `protocol=https\nhost=${host}\nusername=x-access-token\npassword=${token}\n\n`;
  const result = await runCommandWithStdin(
    'git',
    ['credential-store', '--file', credFile, 'store'],
    credentialInput,
    5000
  );
  if (result.code !== 0) {
    throw new Error(redactToken(result.stderr.trim() || 'git credential-store failed', token));
  }
}

/**
 * Handle GitHub-related API routes
 */
export async function handleGitHubRoutes(
  req: Request,
  url: URL
): Promise<Response | undefined> {

  // GET /api/github/status - Check GitHub connection status
  if (url.pathname === '/api/github/status' && req.method === 'GET') {
    const token = loadToken();
    const configured = isGitHubConfigured();

    if (!configured) {
      return new Response(JSON.stringify({
        connected: false,
        configured: false,
        message: 'GitHub OAuth not configured. Set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET.'
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (!token) {
      return new Response(JSON.stringify({
        connected: false,
        configured: true,
        message: 'Not connected to GitHub'
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Verify token is still valid by fetching user info
    try {
      const userResponse = await fetch('https://api.github.com/user', {
        headers: {
          'Authorization': `Bearer ${token.access_token}`,
          'Accept': 'application/vnd.github.v3+json',
          'User-Agent': 'Agentic'
        }
      });

      if (!userResponse.ok) {
        deleteToken();
        return new Response(JSON.stringify({
          connected: false,
          configured: true,
          message: 'Token expired or invalid'
        }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const user = await userResponse.json() as GitHubUser;

      return new Response(JSON.stringify({
        connected: true,
        configured: true,
        user: {
          login: user.login,
          name: user.name,
          avatar_url: user.avatar_url
        }
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      console.error('GitHub API error:', error);
      return new Response(JSON.stringify({
        connected: false,
        configured: true,
        message: 'Failed to verify GitHub connection'
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  // GET /api/github/auth - Start OAuth flow
  if (url.pathname === '/api/github/auth' && req.method === 'GET') {
    if (!isGitHubConfigured()) {
      return new Response(JSON.stringify({
        success: false,
        error: 'GitHub OAuth not configured'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Generate OAuth URL with full access scopes
    // The 'repo' scope includes push access to public and private repositories
    const scopes = [
      'repo',           // Full control of private repositories (includes push/pull)
      'user',           // Full access to user profile (includes user:email, user:follow, read:user)
      'delete_repo',    // Delete repositories
      'workflow',       // Update GitHub Action workflows
      'write:packages', // Upload/publish packages
      'read:packages',  // Download packages
      'admin:org',      // Full control of orgs and teams
      'gist',           // Create gists
      'project'         // Full control of projects
    ].join(' ');
    const state = Math.random().toString(36).substring(7);

    const authUrl = new URL('https://github.com/login/oauth/authorize');
    authUrl.searchParams.set('client_id', getGitHubClientId());
    authUrl.searchParams.set('redirect_uri', getGitHubRedirectUri());
    authUrl.searchParams.set('scope', scopes);
    authUrl.searchParams.set('state', state);

    return new Response(JSON.stringify({
      success: true,
      authUrl: authUrl.toString()
    }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // GET /api/github/callback - OAuth callback
  if (url.pathname === '/api/github/callback' && req.method === 'GET') {
    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error');

    if (error) {
      // Redirect to app with error
      return new Response(null, {
        status: 302,
        headers: {
          'Location': `/?github_error=${encodeURIComponent(error)}`
        }
      });
    }

    if (!code) {
      return new Response(null, {
        status: 302,
        headers: {
          'Location': '/?github_error=no_code'
        }
      });
    }

    try {
      // Exchange code for token
      const tokenResponse = await fetch('https://github.com/login/oauth/access_token', {
        method: 'POST',
        headers: {
          'Accept': 'application/json',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          client_id: getGitHubClientId(),
          client_secret: getGitHubClientSecret(),
          code,
          redirect_uri: getGitHubRedirectUri()
        })
      });

      const tokenData = await tokenResponse.json() as GitHubTokenData & { error?: string };

      if (tokenData.error) {
        return new Response(null, {
          status: 302,
          headers: {
            'Location': `/?github_error=${encodeURIComponent(tokenData.error)}`
          }
        });
      }

      // Save token
      saveToken(tokenData);

      // Redirect back to app with success
      return new Response(null, {
        status: 302,
        headers: {
          'Location': '/?github_connected=true'
        }
      });
    } catch (error) {
      console.error('GitHub OAuth error:', error);
      return new Response(null, {
        status: 302,
        headers: {
          'Location': '/?github_error=exchange_failed'
        }
      });
    }
  }

  // POST /api/github/disconnect - Disconnect GitHub
  if (url.pathname === '/api/github/disconnect' && req.method === 'POST') {
    deleteToken();
    return new Response(JSON.stringify({
      success: true,
      message: 'Disconnected from GitHub'
    }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // POST /api/github/configure - Configure GitHub OAuth credentials
  if (url.pathname === '/api/github/configure' && req.method === 'POST') {
    try {
      const body = await req.json() as { clientId: string; clientSecret: string };
      const { clientId, clientSecret } = body;

      // Validate inputs
      if (!clientId || !clientSecret) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Client ID and Secret are required'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Validate format - Client ID should be alphanumeric, minimum 20 chars
      if (!/^[A-Za-z0-9]{20,}$/.test(clientId)) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Invalid Client ID format. Expected: alphanumeric, 20+ characters'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Validate format - Client Secret should be 40-character hex string
      if (!/^[a-f0-9]{40}$/.test(clientSecret)) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Invalid Client Secret format. Expected: 40 hexadecimal characters'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Write to .env file
      await writeGitHubCredentialsToEnv(clientId, clientSecret);

      // Reload process.env
      reloadEnvironmentVariables();

      return new Response(JSON.stringify({
        success: true,
        message: 'GitHub OAuth configured successfully'
      }), {
        headers: { 'Content-Type': 'application/json' },
      });

    } catch (error) {
      console.error('Failed to configure GitHub OAuth:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return new Response(JSON.stringify({
        success: false,
        error: `Configuration failed: ${errorMsg}`
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  // GET /api/github/enterprise/status - Check GitHub Enterprise connection status
  if (url.pathname === '/api/github/enterprise/status' && req.method === 'GET') {
    const enterprise = loadEnterpriseConfig();
    if (!enterprise) {
      return new Response(JSON.stringify({
        connected: false,
        message: 'Not connected to GitHub Enterprise'
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    try {
      const apiBase = getGitHubApiBase(enterprise.host);
      const userResponse = await fetch(`${apiBase}/user`, {
        headers: {
          'Authorization': `Bearer ${enterprise.access_token}`,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Agentic'
        }
      });

      if (!userResponse.ok) {
        return new Response(JSON.stringify({
          connected: false,
          host: enterprise.host,
          message: userResponse.status === 401
            ? 'Enterprise token expired or invalid'
            : `GitHub Enterprise API error (${userResponse.status})`
        }), {
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const user = await userResponse.json() as GitHubUser;
      return new Response(JSON.stringify({
        connected: true,
        host: enterprise.host,
        user: {
          login: user.login,
          name: user.name,
          avatar_url: user.avatar_url
        }
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      console.error('GitHub Enterprise API error:', error);
      return new Response(JSON.stringify({
        connected: false,
        host: enterprise.host,
        message: 'Failed to verify GitHub Enterprise connection'
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  // POST /api/github/enterprise/connect - Connect GitHub Enterprise via host + PAT
  if (url.pathname === '/api/github/enterprise/connect' && req.method === 'POST') {
    try {
      const body = await req.json() as { host?: string; token?: string };
      const rawHost = typeof body.host === 'string' ? body.host : '';
      const rawToken = typeof body.token === 'string' ? body.token.trim() : '';

      const host = normalizeGitHubHost(rawHost);
      if (!host) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Enter a valid GitHub Enterprise host (e.g. https://your-org.ghe.com)'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (host === 'github.com') {
        return new Response(JSON.stringify({
          success: false,
          error: 'Use the GitHub.com account section above for github.com; enter your Enterprise hostname here.'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (!rawToken) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Personal Access Token is required'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const apiBase = getGitHubApiBase(host);
      const userResponse = await fetch(`${apiBase}/user`, {
        headers: {
          'Authorization': `Bearer ${rawToken}`,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'Agentic'
        }
      });

      if (!userResponse.ok) {
        const detail = userResponse.status === 401
          ? 'Invalid or expired Personal Access Token'
          : `GitHub Enterprise returned HTTP ${userResponse.status} from ${apiBase}/user`;
        return new Response(JSON.stringify({
          success: false,
          error: detail
        }), {
          status: userResponse.status === 401 ? 401 : 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const user = await userResponse.json() as GitHubUser;
      saveEnterpriseConfig({ host, access_token: rawToken, login: user.login });

      // Best-effort sync to GitHub CLI (gh) for PRs, merges, and repo management
      const ghSync = await syncGhCliAuth(host, rawToken);

      return new Response(JSON.stringify({
        success: true,
        host,
        user: {
          login: user.login,
          name: user.name,
          avatar_url: user.avatar_url
        },
        ghConfigured: ghSync.ok,
        ghWarning: ghSync.warning
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      console.error('GitHub Enterprise connect error:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      return new Response(JSON.stringify({
        success: false,
        error: `Could not connect to GitHub Enterprise: ${errorMsg}`
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  // POST /api/github/enterprise/disconnect - Disconnect GitHub Enterprise
  if (url.pathname === '/api/github/enterprise/disconnect' && req.method === 'POST') {
    const existing = loadEnterpriseConfig();
    deleteEnterpriseConfig();
    if (existing) {
      await logoutGhCliAuth(existing.host, existing.login).catch(() => undefined);
    }
    return new Response(JSON.stringify({
      success: true,
      message: 'Disconnected from GitHub Enterprise'
    }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // GET /api/github/repos - List user's repositories
  if (url.pathname === '/api/github/repos' && req.method === 'GET') {
    const source = url.searchParams.get('source');
    const isEnterprise = source === 'enterprise';

    let accessToken: string;
    let apiBase: string;
    if (isEnterprise) {
      const enterprise = loadEnterpriseConfig();
      if (!enterprise) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Not connected to GitHub Enterprise'
        }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      accessToken = enterprise.access_token;
      apiBase = getGitHubApiBase(enterprise.host);
    } else {
      const token = loadToken();
      if (!token) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Not connected to GitHub'
        }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      accessToken = token.access_token;
      apiBase = 'https://api.github.com';
    }

    try {
      const page = url.searchParams.get('page') || '1';
      const perPage = url.searchParams.get('per_page') || '30';
      const sort = url.searchParams.get('sort') || 'updated';

      const reposResponse = await fetch(
        `${apiBase}/user/repos?page=${page}&per_page=${perPage}&sort=${sort}&affiliation=owner,collaborator,organization_member`,
        {
          headers: {
            'Authorization': `Bearer ${accessToken}`,
            'Accept': isEnterprise ? 'application/vnd.github+json' : 'application/vnd.github.v3+json',
            ...(isEnterprise ? { 'X-GitHub-Api-Version': '2022-11-28' } : {}),
            'User-Agent': 'Agentic'
          }
        }
      );

      if (!reposResponse.ok) {
        throw new Error(`GitHub API error: ${reposResponse.status}`);
      }

      const repos = await reposResponse.json() as GitHubRepo[];

      return new Response(JSON.stringify({
        success: true,
        repos: repos.map(repo => ({
          id: repo.id,
          name: repo.name,
          full_name: repo.full_name,
          private: repo.private,
          description: repo.description,
          html_url: repo.html_url,
          clone_url: repo.clone_url,
          default_branch: repo.default_branch,
          owner: {
            login: repo.owner.login,
            avatar_url: repo.owner.avatar_url
          }
        }))
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      console.error('GitHub repos error:', error);
      return new Response(JSON.stringify({
        success: false,
        error: 'Failed to fetch repositories'
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  // POST /api/github/clone - Clone a repository to session directory
  if (url.pathname === '/api/github/clone' && req.method === 'POST') {
    let activeToken: string | undefined;
    try {
      const body = await req.json() as { repoUrl: string; targetDir?: string; sessionId?: string };
      const { repoUrl, sessionId } = body;
      let { targetDir } = body;
      let mayReplaceWorkspaceContents = false;

      const repoHost = repoUrl ? parseHostFromRepoUrl(repoUrl) : null;
      const isEnterpriseRepo = !!(repoHost && repoHost !== 'github.com');

      let authenticatedUrl: string;
      if (isEnterpriseRepo) {
        const enterprise = loadEnterpriseConfig();
        if (!enterprise || enterprise.host !== repoHost) {
          return new Response(JSON.stringify({
            success: false,
            error: `Not connected to GitHub Enterprise (${repoHost})`
          }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        activeToken = enterprise.access_token;
        authenticatedUrl = buildAuthenticatedRepoUrl(repoUrl, enterprise.host, enterprise.access_token);
      } else {
        const token = loadToken();
        if (!token) {
          return new Response(JSON.stringify({
            success: false,
            error: 'Not connected to GitHub'
          }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        activeToken = token.access_token;
        // Inject token into clone URL for authentication (original github.com flow)
        authenticatedUrl = repoUrl
          ? repoUrl.replace('https://github.com/', `https://${token.access_token}@github.com/`)
          : '';
      }

      // Phase 0.1: Clone into workspace/ subdirectory instead of session root
      // If sessionId is provided, look up the working directory and get workspace path
      let workspaceDir: string | undefined;
      if (!targetDir && sessionId) {
        const { sessionDb } = await import('../database');
        const session = sessionDb.getSession(sessionId);
        if (session) {
          if (session.workspace_origin !== 'managed') {
            return new Response(JSON.stringify({
              success: false,
              error: 'Refusing to clone over a user-selected or legacy directory',
            }), { status: 409, headers: { 'Content-Type': 'application/json' } });
          }
          workspaceDir = session.workspace_path;
          targetDir = session.working_directory; // Keep for compatibility
          mayReplaceWorkspaceContents = true;
        }
      } else if (targetDir) {
        // If targetDir is provided directly, assume it's session root and derive workspace
        const sessionIdMatch = path.basename(targetDir).match(/chat-(.+)/);
        if (sessionIdMatch) {
          const paths = getSessionPaths(sessionIdMatch[1]);
          workspaceDir = paths.workspace;
        } else {
          // Not a session directory, use as-is
          workspaceDir = targetDir;
        }
      }

      if (!repoUrl || !workspaceDir) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Missing repoUrl or targetDir/sessionId'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      const { exec } = await import('child_process');
      const { promisify } = await import('util');
      const execAsync = promisify(exec);

      // Check if workspace directory exists and is not empty
      const dirExists = fs.existsSync(workspaceDir);
      const dirContents = dirExists ? fs.readdirSync(workspaceDir) : [];
      const hasGitFolder = dirContents.includes('.git');

      if (hasGitFolder) {
        // Already a git repo - just pull latest
        console.log(`📂 Workspace already has .git, pulling latest...`);
        const { stdout, stderr } = await execAsync(
          `cd "${workspaceDir}" && git pull`,
          { timeout: 120000 }
        );
        if (stdout) console.log(redactToken(stdout, activeToken));
        if (stderr) console.log(redactToken(stderr, activeToken));
        console.log('✅ Repository updated');
      } else if (dirExists && dirContents.length > 0) {
        if (!mayReplaceWorkspaceContents) {
          return new Response(JSON.stringify({
            success: false,
            error: 'Refusing to clear a directory that is not explicitly Agentic-owned',
          }), { status: 409, headers: { 'Content-Type': 'application/json' } });
        }
        // Directory exists with content but no .git - clear it and clone fresh
        console.log(`📂 Workspace exists with content, clearing and cloning fresh...`);

        // Remove all existing files/folders in the directory
        for (const item of dirContents) {
          const itemPath = `${workspaceDir}/${item}`;
          fs.rmSync(itemPath, { recursive: true, force: true });
        }
        console.log(`🗑️ Cleared ${dirContents.length} items from workspace`);

        // Now clone into the empty directory
        const cloneResult = await runCommandWithStdin('git', ['clone', authenticatedUrl, workspaceDir], undefined, 120000);
        if (cloneResult.stdout) console.log(redactToken(cloneResult.stdout, activeToken));
        if (cloneResult.stderr) console.log(redactToken(cloneResult.stderr, activeToken));
        if (cloneResult.code !== 0) {
          throw new Error(redactToken(cloneResult.stderr.trim() || 'git clone failed', activeToken));
        }
        console.log('✅ Repository cloned successfully to workspace/');
      } else {
        // Empty or non-existent directory - clone normally
        console.log(`🔄 Cloning repository to workspace: ${workspaceDir}...`);
        const cloneResult = await runCommandWithStdin('git', ['clone', authenticatedUrl, workspaceDir], undefined, 120000);
        if (cloneResult.stdout) console.log(redactToken(cloneResult.stdout, activeToken));
        if (cloneResult.stderr) console.log(redactToken(cloneResult.stderr, activeToken));
        if (cloneResult.code !== 0) {
          throw new Error(redactToken(cloneResult.stderr.trim() || 'git clone failed', activeToken));
        }
        console.log('✅ Repository cloned successfully to workspace/');
      }

      // Configure git credentials for push access (in workspace)
      try {
        await configureGitCredentials(workspaceDir);
      } catch (error) {
        console.warn('Warning: Failed to configure git credentials:', error);
        // Don't fail the whole operation if this fails
      }

      return new Response(JSON.stringify({
        success: true,
        message: 'Repository cloned successfully to workspace/ (with push access configured)',
        path: workspaceDir
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      const errorMsg = redactToken(error instanceof Error ? error.message : 'Unknown error', activeToken);
      console.error('Clone error:', errorMsg);
      return new Response(JSON.stringify({
        success: false,
        error: `Failed to clone repository: ${errorMsg}`
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  // GET /api/github/token - Get access token (for agent use)
  if (url.pathname === '/api/github/token' && req.method === 'GET') {
    const source = url.searchParams.get('source');
    const requestedHost = url.searchParams.get('host');
    const normalizedRequestedHost = requestedHost ? normalizeGitHubHost(requestedHost) : null;

    if (source === 'enterprise' || (normalizedRequestedHost && normalizedRequestedHost !== 'github.com')) {
      const enterprise = loadEnterpriseConfig();
      if (!enterprise || (normalizedRequestedHost && enterprise.host !== normalizedRequestedHost)) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Not connected to GitHub Enterprise'
        }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        success: true,
        token: enterprise.access_token,
        host: enterprise.host
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const token = loadToken();
    if (!token) {
      return new Response(JSON.stringify({
        success: false,
        error: 'Not connected to GitHub'
      }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({
      success: true,
      token: token.access_token
    }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // POST /api/github/configure-credentials - Configure git credentials for a repository
  if (url.pathname === '/api/github/configure-credentials' && req.method === 'POST') {
    try {
      const body = await req.json() as { repoDir?: string; sessionId?: string };
      let { repoDir } = body;
      const { sessionId } = body;

      // If sessionId is provided, look up the working directory
      if (!repoDir && sessionId) {
        const { sessionDb } = await import('../database');
        const session = sessionDb.getSession(sessionId);
        if (session) {
          repoDir = session.workspace_path;
        }
      }

      if (!repoDir) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Missing repoDir or sessionId'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      // Check if it's a git repository
      if (!fs.existsSync(path.join(repoDir, '.git'))) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Not a git repository'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      await configureGitCredentials(repoDir);

      return new Response(JSON.stringify({
        success: true,
        message: 'Git credentials configured for push access'
      }), {
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      console.error('Configure credentials error:', error);
      const errorMsg = error instanceof Error ? error.message : 'Unknown error';
      const isNotConnected = errorMsg.startsWith('Not connected to GitHub');
      return new Response(JSON.stringify({
        success: false,
        error: isNotConnected ? errorMsg : `Failed to configure git credentials: ${errorMsg}`
      }), {
        status: isNotConnected ? 401 : 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }
  }

  // Route not handled by this module
  return undefined;
}

/**
 * Get GitHub token for use in git operations
 * Returns null if not connected
 */
export function getGitHubToken(): string | null {
  const token = loadToken();
  return token?.access_token || null;
}

/**
 * Check if GitHub is connected
 */
export function isGitHubConnected(): boolean {
  return loadToken() !== null;
}

/**
 * Configure git credentials for a repository directory.
 * Automatically detects whether the repository belongs to github.com or the
 * configured GitHub Enterprise host so both accounts coexist cleanly.
 */
export async function configureGitCredentials(repoDir: string): Promise<void> {
  const { exec } = await import('child_process');
  const { promisify } = await import('util');
  const execAsync = promisify(exec);

  const { stdout: rawRemoteUrl } = await execAsync(`cd "${repoDir}" && git remote get-url origin`);
  const remoteUrl = rawRemoteUrl.trim();
  const remoteHost = parseHostFromRepoUrl(remoteUrl) || 'github.com';

  if (remoteHost !== 'github.com') {
    const enterprise = loadEnterpriseConfig();
    if (!enterprise || enterprise.host !== remoteHost) {
      throw new Error(`Not connected to GitHub Enterprise (${remoteHost})`);
    }
    const { host, access_token: enterpriseToken } = enterprise;

    try {
      let gcmInstalled = false;
      try {
        const { stdout } = await execAsync('git credential-manager --version', { timeout: 5000 });
        if (stdout) {
          gcmInstalled = true;
          console.log('✅ Git Credential Manager detected');
        }
      } catch {
        console.log('ℹ️  Git Credential Manager not found, using credential.helper store');
      }

      if (gcmInstalled) {
        await execAsync(`cd "${repoDir}" && git config --local credential.helper manager`);
        await execAsync(`cd "${repoDir}" && git config --local credential.https://${host}.helper manager`);
      } else {
        await execAsync(`cd "${repoDir}" && git config --local credential.helper 'store --file ~/.git-credentials'`);
        await execAsync(`cd "${repoDir}" && git config --local credential.helper 'cache --timeout=3600'`);
      }

      if (remoteUrl.startsWith('https://') || remoteUrl.startsWith('http://')) {
        const authenticatedUrl = buildAuthenticatedRepoUrl(remoteUrl, host, enterpriseToken);
        const setUrlResult = await runCommandWithStdin('git', ['-C', repoDir, 'remote', 'set-url', 'origin', authenticatedUrl], undefined, 5000);
        if (setUrlResult.code !== 0) {
          throw new Error(redactToken(setUrlResult.stderr.trim() || 'git remote set-url failed', enterpriseToken));
        }
      }

      if (!gcmInstalled) {
        await storeGitCredential(host, enterpriseToken);
      }

      // Ensure gh CLI is also authenticated for this Enterprise host
      await syncGhCliAuth(host, enterpriseToken).catch(() => undefined);

      console.log(`✅ Git credentials configured for GitHub Enterprise (${host})`);
      return;
    } catch (error) {
      const msg = redactToken(error instanceof Error ? error.message : String(error), enterpriseToken);
      console.error('Failed to configure GitHub Enterprise git credentials:', msg);
      throw new Error(msg);
    }
  }

  // Original github.com flow (unchanged)
  const token = loadToken();
  if (!token) {
    throw new Error('Not connected to GitHub');
  }

  try {
    // Check if Git Credential Manager is installed
    let gcmInstalled = false;
    try {
      const { stdout } = await execAsync('git credential-manager --version', { timeout: 5000 });
      if (stdout) {
        gcmInstalled = true;
        console.log('✅ Git Credential Manager detected');
      }
    } catch {
      // GCM not installed, fall back to credential.helper
      console.log('ℹ️  Git Credential Manager not found, using credential.helper store');
    }

    if (gcmInstalled) {
      // Use Git Credential Manager (GCM) for persistent credential storage
      // GCM stores credentials in OS-level secure storage (Windows Credential Manager, macOS Keychain, Linux Secret Service)
      await execAsync(`cd "${repoDir}" && git config --local credential.helper manager`);

      // Also configure credential.helper for fallback
      await execAsync(`cd "${repoDir}" && git config --local credential.https://github.com.helper manager`);
    } else {
      // Fallback: Use credential.helper store with cache
      // Store credentials in ~/.git-credentials (persistent across updates)
      await execAsync(`cd "${repoDir}" && git config --local credential.helper 'store --file ~/.git-credentials'`);

      // Also add a cache layer for performance (credentials cached in memory for 1 hour)
      await execAsync(`cd "${repoDir}" && git config --local credential.helper 'cache --timeout=3600'`);
    }

    // Set the remote URL with embedded token for initial authentication
    const cleanUrl = remoteUrl.replace(/https:\/\/(.*@)?github\.com\//, 'https://github.com/');
    const authenticatedUrl = cleanUrl.replace('https://github.com/', `https://x-access-token:${token.access_token}@github.com/`);

    await execAsync(`cd "${repoDir}" && git remote set-url origin "${authenticatedUrl}"`);

    // Manually store credentials in git credential store for persistence
    // This ensures credentials persist even if GCM is not installed
    if (!gcmInstalled) {
      const credentialInput = `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${token.access_token}\n\n`;
      await execAsync(`cd "${repoDir}" && echo "${credentialInput.replace(/\n/g, '\\n')}" | git credential-store --file ~/.git-credentials store`, { timeout: 5000 });
    }

    console.log('✅ Git credentials configured for persistent push access');
  } catch (error) {
    console.error('Failed to configure git credentials:', error);
    throw error;
  }
}
