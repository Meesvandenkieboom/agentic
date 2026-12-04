/**
 * Agentic - Modern chat interface for Claude Agent SDK
 * Copyright (C) 2025 KenKai
 *
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see <https://www.gnu.org/licenses/>.
 */

import type { ProviderType } from '../client/config/models';
import { getAnthropicTokens, saveTokens } from './tokenStorage';
import { refreshAccessToken, isTokenExpired, type OAuthTokens } from './oauth';

export interface ProviderConfig {
  baseUrl?: string;
  apiKey: string;
  name: string;
  oauthTokens?: OAuthTokens | null;
}

// Cache for API keys to avoid repeated reads from process.env
// This cache is populated on first call to getProviders() AFTER .env is loaded
let cachedAnthropicKey: string | null = null;
let inFlightOAuthRefresh: Promise<OAuthTokens> | null = null;

async function refreshAnthropicOAuthSingleFlight(refreshToken: string): Promise<OAuthTokens> {
  if (!inFlightOAuthRefresh) {
    inFlightOAuthRefresh = (async () => {
      const newTokens = await refreshAccessToken(refreshToken);
      await saveTokens(newTokens);
      return newTokens;
    })().finally(() => {
      inFlightOAuthRefresh = null;
    });
  }
  return inFlightOAuthRefresh;
}

/**
 * Purely resolve Anthropic auth environment variables without mutating global `process.env`.
 * Safe for concurrent Claude chats and cross-provider Anthropic subagents.
 */
export async function resolveAnthropicAuthEnv(): Promise<Record<string, string>> {
  const providers = await getProviders();
  const config = providers.anthropic;

  if (config.oauthTokens) {
    let tokens = config.oauthTokens;
    if (isTokenExpired(tokens.expiresAt)) {
      console.log('⏳ OAuth token expired, refreshing...');
      try {
        tokens = await refreshAnthropicOAuthSingleFlight(tokens.refreshToken);
        console.log('✅ OAuth token refreshed successfully');
      } catch (error) {
        console.error('❌ Failed to refresh OAuth token:', error);
        console.log('⚠️  Falling back to API key authentication');
      }
    }

    if (tokens && !isTokenExpired(tokens.expiresAt)) {
      return { CLAUDE_CODE_OAUTH_TOKEN: tokens.accessToken };
    }
  }

  if (!config.apiKey || config.apiKey.trim() === '') {
    throw new Error(
      'Missing Anthropic API key. ' +
      'Please set ANTHROPIC_API_KEY in your .env file. ' +
      'Get your API key from https://console.anthropic.com/ or run "bun run login" to use OAuth'
    );
  }

  return {
    ANTHROPIC_API_KEY: config.apiKey,
    ...(config.baseUrl ? { ANTHROPIC_BASE_URL: config.baseUrl } : {}),
  };
}

/** Build a clean env object for spawning a Claude SDK subprocess with resolved auth. */
export function buildClaudeSubprocessEnv(authEnv: Record<string, string>, extra: Record<string, string> = {}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.CLAUDE_CODE_OAUTH_TOKEN;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_BASE_URL;
  return { ...env, ...authEnv, ...extra };
}

/**
 * Provider configurations
 * Maps provider types to their API configurations
 * IMPORTANT: Reads API keys from process.env dynamically on first call,
 * ensuring .env has been loaded before capturing the keys
 */
export async function getProviders(): Promise<Record<ProviderType, ProviderConfig>> {
  // Populate cache on first call (AFTER .env is loaded by initializeStartup)
  if (cachedAnthropicKey === null) {
    cachedAnthropicKey = process.env.ANTHROPIC_API_KEY || '';
  }

  // Check for OAuth tokens for Anthropic provider
  const oauthTokens = await getAnthropicTokens();

  return {
    'anthropic': {
      // No baseUrl = uses default Anthropic endpoint (https://api.anthropic.com)
      apiKey: cachedAnthropicKey || '',
      name: 'Anthropic',
      oauthTokens,
    },
    'codex': {
      // Codex uses its own CLI authentication, no API key needed
      apiKey: '',
      name: 'OpenAI Codex',
      oauthTokens: null,
    },
    'gemini': {
      // agy owns its Google login
      apiKey: '',
      name: 'Google Gemini',
      oauthTokens: null,
    },
  };
}

/**
 * Configure environment for a specific provider
 * Sets ANTHROPIC_BASE_URL and ANTHROPIC_API_KEY env vars
 *
 * IMPORTANT: For Anthropic provider, prioritizes OAuth over API key
 * If OAuth tokens exist, they will be used instead of the API key
 */
export async function configureProvider(provider: ProviderType): Promise<void> {
  // App Server owns Codex authentication. Starting a Codex chat must not alter
  // the environment used by concurrently starting Claude chats.
  if (provider === 'codex' || provider === 'gemini') return;
  const authEnv = await resolveAnthropicAuthEnv();

  // Keep process.env synchronized for any legacy callers while resolving auth cleanly first
  // (never deleting existing keys across an async refresh boundary).
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_BASE_URL;
  for (const [key, value] of Object.entries(authEnv)) {
    process.env[key] = value;
  }
}

/**
 * Get masked API key for logging (shows last 3 chars)
 */
export function getMaskedApiKey(apiKey: string): string {
  if (!apiKey || apiKey.length < 6) return '***';
  return `${apiKey.slice(0, 3)}...${apiKey.slice(-3)}`;
}
