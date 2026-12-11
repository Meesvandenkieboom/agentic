import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  buildAuthenticatedRepoUrl,
  getGitHubApiBase,
  handleGitHubRoutes,
  normalizeGitHubHost,
  parseHostFromRepoUrl,
  redactToken,
} from './github';

describe('GitHub Enterprise host and URL helpers', () => {
  it('normalizes GHE data residency, self-hosted, and github.com hosts', () => {
    expect(normalizeGitHubHost('https://bouy-group-bv.ghe.com/')).toBe('bouy-group-bv.ghe.com');
    expect(normalizeGitHubHost('bouy-group-bv.ghe.com')).toBe('bouy-group-bv.ghe.com');
    expect(normalizeGitHubHost('https://api.bouy-group-bv.ghe.com/')).toBe('bouy-group-bv.ghe.com');
    expect(normalizeGitHubHost('https://GitHub.Company.Internal/some/path')).toBe('github.company.internal');
    expect(normalizeGitHubHost('https://ghe.example.com:8443/')).toBe('ghe.example.com:8443');
    expect(normalizeGitHubHost('github.com')).toBe('github.com');

    expect(normalizeGitHubHost('')).toBeNull();
    expect(normalizeGitHubHost('not a host')).toBeNull();
    expect(normalizeGitHubHost('https://user:pass@bouy-group-bv.ghe.com')).toBeNull();
    expect(normalizeGitHubHost('localhost')).toBeNull();
  });

  it('derives the right REST API base URL for github.com, *.ghe.com, and GHES', () => {
    expect(getGitHubApiBase('github.com')).toBe('https://api.github.com');
    expect(getGitHubApiBase('https://bouy-group-bv.ghe.com/')).toBe('https://api.bouy-group-bv.ghe.com');
    expect(getGitHubApiBase('github.corp.internal')).toBe('https://github.corp.internal/api/v3');
  });

  it('parses hostnames from HTTPS, authenticated HTTPS, and SSH repo URLs', () => {
    expect(parseHostFromRepoUrl('https://github.com/owner/repo.git')).toBe('github.com');
    expect(parseHostFromRepoUrl('https://bouy-group-bv.ghe.com/org/repo.git')).toBe('bouy-group-bv.ghe.com');
    expect(parseHostFromRepoUrl('https://x-access-token:secret@bouy-group-bv.ghe.com/org/repo.git')).toBe('bouy-group-bv.ghe.com');
    expect(parseHostFromRepoUrl('git@bouy-group-bv.ghe.com:org/repo.git')).toBe('bouy-group-bv.ghe.com');
    expect(parseHostFromRepoUrl('ssh://git@github.corp.internal/org/repo.git')).toBe('github.corp.internal');
    expect(parseHostFromRepoUrl('')).toBeNull();
  });

  it('builds authenticated repo URLs and rejects mismatched hosts', () => {
    const authed = buildAuthenticatedRepoUrl(
      'https://bouy-group-bv.ghe.com/org/repo.git',
      'bouy-group-bv.ghe.com',
      'ghp_test123'
    );
    expect(authed).toBe('https://x-access-token:ghp_test123@bouy-group-bv.ghe.com/org/repo.git');

    expect(() =>
      buildAuthenticatedRepoUrl('https://github.com/owner/repo.git', 'bouy-group-bv.ghe.com', 'ghp_test123')
    ).toThrow(/does not match/);
  });

  it('redacts tokens from error messages', () => {
    expect(redactToken('fatal: https://x-access-token:secret_tok@host/a/b', 'secret_tok')).toBe(
      'fatal: https://x-access-token:[REDACTED]@host/a/b'
    );
  });
});

describe('GitHub Enterprise API routes alongside github.com', () => {
  let tempDir: string;
  let tempGhDir: string;
  let origAppDataDir: string | undefined;
  let origGhConfigDir: string | undefined;
  let origFetch: typeof globalThis.fetch;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-gh-test-'));
    tempGhDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentic-ghcli-test-'));
    origAppDataDir = process.env.AGENTIC_APP_DATA_DIR;
    origGhConfigDir = process.env.GH_CONFIG_DIR;
    process.env.AGENTIC_APP_DATA_DIR = tempDir;
    process.env.GH_CONFIG_DIR = tempGhDir;
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    if (origAppDataDir === undefined) delete process.env.AGENTIC_APP_DATA_DIR;
    else process.env.AGENTIC_APP_DATA_DIR = origAppDataDir;
    if (origGhConfigDir === undefined) delete process.env.GH_CONFIG_DIR;
    else process.env.GH_CONFIG_DIR = origGhConfigDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(tempGhDir, { recursive: true, force: true });
  });

  it('rejects github.com and invalid hosts on /api/github/enterprise/connect', async () => {
    const res1 = await handleGitHubRoutes(
      new Request('http://localhost:3001/api/github/enterprise/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: 'https://github.com', token: 'ghp_abc' }),
      }),
      new URL('http://localhost:3001/api/github/enterprise/connect')
    );
    expect(res1?.status).toBe(400);

    const res2 = await handleGitHubRoutes(
      new Request('http://localhost:3001/api/github/enterprise/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: 'invalid host', token: 'ghp_abc' }),
      }),
      new URL('http://localhost:3001/api/github/enterprise/connect')
    );
    expect(res2?.status).toBe(400);
  });

  it('connects Enterprise via PAT, lists repos independently of github.com, and disconnects cleanly', async () => {
    // Seed an existing github.com token to verify coexistence
    fs.writeFileSync(
      path.join(tempDir, 'github-token.json'),
      JSON.stringify({ access_token: 'gho_personal_token', token_type: 'bearer', scope: 'repo' })
    );

    const seenRequests: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenRequests.push({ url: urlStr, auth: headers.get('Authorization') });

      if (urlStr === 'https://api.bouy-group-bv.ghe.com/user') {
        return new Response(
          JSON.stringify({ login: 'mees-work', id: 2, name: 'Mees Work', avatar_url: 'https://avatars.bouy-group-bv.ghe.com/u/2' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.startsWith('https://api.bouy-group-bv.ghe.com/user/repos')) {
        return new Response(
          JSON.stringify([
            {
              id: 101,
              name: 'work-app',
              full_name: 'bouy/work-app',
              private: true,
              description: 'Enterprise repo',
              html_url: 'https://bouy-group-bv.ghe.com/bouy/work-app',
              clone_url: 'https://bouy-group-bv.ghe.com/bouy/work-app.git',
              default_branch: 'main',
              owner: { login: 'bouy', avatar_url: 'https://avatars.bouy-group-bv.ghe.com/u/10' },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (urlStr.startsWith('https://api.github.com/user/repos')) {
        return new Response(
          JSON.stringify([
            {
              id: 202,
              name: 'home-app',
              full_name: 'mees/home-app',
              private: false,
              description: 'Personal repo',
              html_url: 'https://github.com/mees/home-app',
              clone_url: 'https://github.com/mees/home-app.git',
              default_branch: 'main',
              owner: { login: 'mees', avatar_url: 'https://avatars.githubusercontent.com/u/1' },
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof globalThis.fetch;

    // 1. Connect Enterprise
    const connectRes = await handleGitHubRoutes(
      new Request('http://localhost:3001/api/github/enterprise/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: 'https://bouy-group-bv.ghe.com/', token: 'ghp_work_secret' }),
      }),
      new URL('http://localhost:3001/api/github/enterprise/connect')
    );
    expect(connectRes?.status).toBe(200);
    const connectJson = await connectRes!.json() as { success: boolean; host: string; user: { login: string } };
    expect(connectJson.success).toBe(true);
    expect(connectJson.host).toBe('bouy-group-bv.ghe.com');
    expect(connectJson.user.login).toBe('mees-work');

    // 2. Enterprise status
    const statusRes = await handleGitHubRoutes(
      new Request('http://localhost:3001/api/github/enterprise/status'),
      new URL('http://localhost:3001/api/github/enterprise/status')
    );
    const statusJson = await statusRes!.json() as { connected: boolean; host: string; user: { login: string } };
    expect(statusJson.connected).toBe(true);
    expect(statusJson.host).toBe('bouy-group-bv.ghe.com');
    expect(statusJson.user.login).toBe('mees-work');

    // 3. Default /api/github/repos still uses github.com + personal token
    const ghReposRes = await handleGitHubRoutes(
      new Request('http://localhost:3001/api/github/repos?per_page=10'),
      new URL('http://localhost:3001/api/github/repos?per_page=10')
    );
    const ghReposJson = await ghReposRes!.json() as { success: boolean; repos: Array<{ full_name: string }> };
    expect(ghReposJson.success).toBe(true);
    expect(ghReposJson.repos[0].full_name).toBe('mees/home-app');

    // 4. /api/github/repos?source=enterprise uses GHE API + work PAT
    const entReposRes = await handleGitHubRoutes(
      new Request('http://localhost:3001/api/github/repos?source=enterprise&per_page=10'),
      new URL('http://localhost:3001/api/github/repos?source=enterprise&per_page=10')
    );
    const entReposJson = await entReposRes!.json() as { success: boolean; repos: Array<{ full_name: string; clone_url: string }> };
    expect(entReposJson.success).toBe(true);
    expect(entReposJson.repos[0].full_name).toBe('bouy/work-app');
    expect(entReposJson.repos[0].clone_url).toBe('https://bouy-group-bv.ghe.com/bouy/work-app.git');

    expect(seenRequests.some(r => r.url.startsWith('https://api.github.com/user/repos') && r.auth === 'Bearer gho_personal_token')).toBe(true);
    expect(seenRequests.some(r => r.url.startsWith('https://api.bouy-group-bv.ghe.com/user/repos') && r.auth === 'Bearer ghp_work_secret')).toBe(true);

    // 5. Token endpoint routes default to github.com and source=enterprise/host to GHE
    const defaultTokRes = await handleGitHubRoutes(
      new Request('http://localhost:3001/api/github/token'),
      new URL('http://localhost:3001/api/github/token')
    );
    expect((await defaultTokRes!.json() as { token: string }).token).toBe('gho_personal_token');

    const entTokRes = await handleGitHubRoutes(
      new Request('http://localhost:3001/api/github/token?host=bouy-group-bv.ghe.com'),
      new URL('http://localhost:3001/api/github/token?host=bouy-group-bv.ghe.com')
    );
    expect((await entTokRes!.json() as { success: boolean; token: string; host: string })).toEqual({
      success: true,
      token: 'ghp_work_secret',
      host: 'bouy-group-bv.ghe.com',
    });

    // 6. Disconnecting Enterprise leaves github-token.json intact
    const disconnectRes = await handleGitHubRoutes(
      new Request('http://localhost:3001/api/github/enterprise/disconnect', { method: 'POST' }),
      new URL('http://localhost:3001/api/github/enterprise/disconnect')
    );
    expect(disconnectRes?.status).toBe(200);
    expect(fs.existsSync(path.join(tempDir, 'github-enterprise.json'))).toBe(false);
    expect(fs.existsSync(path.join(tempDir, 'github-token.json'))).toBe(true);
  });
});
