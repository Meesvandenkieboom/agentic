import React, { useEffect, useState } from 'react';
import { Building2, Eye, EyeOff, Github, Loader2, ScanSearch } from 'lucide-react';
import { AgenticReviewTab } from './AgenticReviewTab';

type Section = 'review' | 'account';
const SECTIONS: { id: Section; label: string; icon: React.ElementType }[] = [
  { id: 'review', label: 'Agentic Review', icon: ScanSearch },
  { id: 'account', label: 'Account', icon: Github },
];

export function GitHubSettingsTab() {
  const [section, setSection] = useState<Section>('review');
  return <div className="p-6 space-y-6">
    <div role="tablist" aria-label="GitHub settings" className="inline-flex rounded-lg border border-white/10 bg-black/20 p-1">
      {SECTIONS.map(({ id, label, icon: Icon }) => <button key={id} role="tab" aria-selected={section === id} onClick={() => setSection(id)}
        className={`flex items-center gap-2 rounded-md px-3 py-1.5 text-sm transition-colors ${section === id ? 'bg-white/10 text-white' : 'text-gray-400 hover:text-gray-200'}`}>
        <Icon size={15} className={section === id ? 'text-blue-400' : ''} />{label}
      </button>)}
    </div>
    {section === 'review' ? <AgenticReviewTab /> : <AccountSection />}
  </div>;
}

interface GitHubStatus { connected: boolean; configured: boolean; user?: { login: string; name: string | null; avatar_url: string }; message?: string }
interface GitHubEnterpriseStatus { connected: boolean; host?: string; user?: { login: string; name: string | null; avatar_url: string }; message?: string }

function AccountSection() {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [enterpriseStatus, setEnterpriseStatus] = useState<GitHubEnterpriseStatus | null>(null);
  const [enterpriseHost, setEnterpriseHost] = useState('');
  const [enterpriseToken, setEnterpriseToken] = useState('');
  const [showEnterpriseToken, setShowEnterpriseToken] = useState(false);
  const [enterpriseBusy, setEnterpriseBusy] = useState(false);
  const [enterpriseError, setEnterpriseError] = useState<string | null>(null);
  const [enterpriseNotice, setEnterpriseNotice] = useState<string | null>(null);

  const load = () => fetch('/api/github/status').then(r => r.json()).then(setStatus).catch(() => setStatus({ connected: false, configured: false, message: 'Couldn’t reach the server.' }));
  const loadEnterprise = () => fetch('/api/github/enterprise/status').then(r => r.json()).then((data: GitHubEnterpriseStatus) => {
    setEnterpriseStatus(data);
    if (data.host) setEnterpriseHost(prev => prev || data.host || '');
  }).catch(() => setEnterpriseStatus({ connected: false, message: 'Couldn’t reach the server.' }));

  useEffect(() => {
    void load();
    void loadEnterprise();
  }, []);

  const connect = async () => {
    setBusy(true);
    const data = await fetch('/api/github/auth').then(r => r.json()).catch(() => null) as { authUrl?: string } | null;
    if (data?.authUrl) window.location.href = data.authUrl;
    else setBusy(false);
  };
  const disconnect = async () => {
    setBusy(true);
    await fetch('/api/github/disconnect', { method: 'POST' }).catch(() => undefined);
    await load();
    setBusy(false);
  };

  const connectEnterprise = async (e: React.FormEvent) => {
    e.preventDefault();
    setEnterpriseError(null);
    setEnterpriseNotice(null);
    setEnterpriseBusy(true);
    try {
      const response = await fetch('/api/github/enterprise/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: enterpriseHost.trim(), token: enterpriseToken.trim() }),
      });
      const data = await response.json() as { success?: boolean; error?: string; ghConfigured?: boolean; ghWarning?: string };
      if (!response.ok || !data.success) {
        setEnterpriseError(data.error || 'Failed to connect to GitHub Enterprise.');
      } else {
        setEnterpriseToken('');
        if (data.ghConfigured) {
          setEnterpriseNotice('Connected. Git credentials and gh CLI are configured for this Enterprise host.');
        } else if (data.ghWarning) {
          setEnterpriseNotice(`Connected for git clone/push. Note for gh CLI: ${data.ghWarning}`);
        }
        await loadEnterprise();
      }
    } catch {
      setEnterpriseError('Couldn’t reach the server.');
    } finally {
      setEnterpriseBusy(false);
    }
  };

  const disconnectEnterprise = async () => {
    setEnterpriseError(null);
    setEnterpriseNotice(null);
    setEnterpriseBusy(true);
    await fetch('/api/github/enterprise/disconnect', { method: 'POST' }).catch(() => undefined);
    await loadEnterprise();
    setEnterpriseBusy(false);
  };

  if (!status || !enterpriseStatus) return <p role="status" className="text-sm text-gray-400">Loading…</p>;
  return <div className="space-y-6">
    <div className="space-y-4">
      <div>
        <h3 className="text-lg font-semibold text-gray-100">GitHub.com account</h3>
        <p className="text-sm text-gray-400 mt-1">Used by chats to clone repositories and push changes. Agentic Review uses its own GitHub App instead.</p>
      </div>
      <div className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-black/20 p-4">
        {status.connected && status.user ? <div className="flex items-center gap-3 min-w-0">
          <img src={status.user.avatar_url} alt="" className="h-9 w-9 rounded-full" />
          <div className="min-w-0"><p className="text-sm text-gray-100 truncate">{status.user.name || status.user.login}</p><p className="text-xs text-gray-400">@{status.user.login}</p></div>
        </div> : <p className="text-sm text-gray-400">{status.configured ? 'Not connected.' : 'GitHub sign-in isn’t set up yet. Use “Connect to GitHub” in the sidebar to configure it.'}</p>}
        {status.configured && <button disabled={busy} onClick={() => void (status.connected ? disconnect() : connect())}
          className="flex items-center gap-2 rounded-lg bg-white/10 hover:bg-white/15 disabled:opacity-50 px-3 py-1.5 text-sm text-gray-100">
          {busy && <Loader2 size={14} className="animate-spin" />}{status.connected ? 'Disconnect' : 'Connect'}
        </button>}
      </div>
    </div>

    <div className="space-y-4">
      <div>
        <h3 className="text-lg font-semibold text-gray-100 flex items-center gap-2">
          <Building2 size={18} className="text-blue-400" />
          GitHub Enterprise
        </h3>
        <p className="text-sm text-gray-400 mt-1">
          Connect a GitHub Enterprise instance (e.g. <code className="text-gray-300">your-org.ghe.com</code> or self-hosted GHES) alongside your GitHub.com account using a Personal Access Token.
        </p>
      </div>

      {enterpriseStatus.connected && enterpriseStatus.user ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-black/20 p-4">
            <div className="flex items-center gap-3 min-w-0">
              <img src={enterpriseStatus.user.avatar_url} alt="" className="h-9 w-9 rounded-full" />
              <div className="min-w-0">
                <p className="text-sm text-gray-100 truncate">{enterpriseStatus.user.name || enterpriseStatus.user.login}</p>
                <p className="text-xs text-gray-400 truncate">@{enterpriseStatus.user.login} · {enterpriseStatus.host}</p>
              </div>
            </div>
            <button disabled={enterpriseBusy} onClick={() => void disconnectEnterprise()}
              className="flex items-center gap-2 rounded-lg bg-white/10 hover:bg-white/15 disabled:opacity-50 px-3 py-1.5 text-sm text-gray-100">
              {enterpriseBusy && <Loader2 size={14} className="animate-spin" />}Disconnect
            </button>
          </div>
          {enterpriseNotice && <p className="text-xs text-emerald-400">{enterpriseNotice}</p>}
        </div>
      ) : (
        <form onSubmit={(e) => void connectEnterprise(e)} className="rounded-xl border border-white/10 bg-black/20 p-4 space-y-4">
          {enterpriseStatus.host && enterpriseStatus.message && (
            <p className="text-xs text-amber-400">{enterpriseStatus.message} ({enterpriseStatus.host})</p>
          )}
          <div className="space-y-1.5">
            <label htmlFor="ghe-host" className="block text-xs font-medium text-gray-300">Enterprise Host URL</label>
            <input
              id="ghe-host"
              type="text"
              value={enterpriseHost}
              onChange={(e) => setEnterpriseHost(e.target.value)}
              placeholder="https://your-org.ghe.com"
              className="w-full rounded-lg border border-white/10 bg-black/30 px-3 py-2 text-sm text-gray-100 placeholder:text-gray-500 focus:outline-none focus:border-white/25"
              required
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="ghe-token" className="block text-xs font-medium text-gray-300">Personal Access Token (PAT)</label>
            <div className="relative">
              <input
                id="ghe-token"
                type={showEnterpriseToken ? 'text' : 'password'}
                value={enterpriseToken}
                onChange={(e) => setEnterpriseToken(e.target.value)}
                placeholder="ghp_... or github_pat_..."
                className="w-full rounded-lg border border-white/10 bg-black/30 pl-3 pr-9 py-2 text-sm text-gray-100 placeholder:text-gray-500 focus:outline-none focus:border-white/25"
                required
              />
              <button
                type="button"
                onClick={() => setShowEnterpriseToken(v => !v)}
                aria-label={showEnterpriseToken ? 'Hide token' : 'Show token'}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-200"
              >
                {showEnterpriseToken ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </div>
            <p className="text-xs text-gray-500">
              For full git + <code className="text-gray-400">gh</code> CLI support (cloning, pushing, PRs, merging), grant <code className="text-gray-400">repo</code>, <code className="text-gray-400">read:org</code>, and <code className="text-gray-400">workflow</code> (classic PAT) or Contents + Pull Requests + Workflows (fine-grained PAT).
            </p>
          </div>
          {enterpriseError && <p className="text-xs text-red-400">{enterpriseError}</p>}
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={enterpriseBusy || !enterpriseHost.trim() || !enterpriseToken.trim()}
              className="flex items-center gap-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 px-3.5 py-1.5 text-sm text-white"
            >
              {enterpriseBusy && <Loader2 size={14} className="animate-spin" />}
              Connect Enterprise
            </button>
          </div>
        </form>
      )}
    </div>
  </div>;
}
