import { useCallback, useEffect, useId, useState, type FormEvent } from 'react';
import { api, errorMessage } from '../api';
import { dateOnly, dateTime } from '../format';
import type { IssuedToken, TokenInfo } from '../types';
import { CopyButton } from './CopyButton';
import { AlertIcon, KeyIcon, Spinner } from './Icons';
import { ConfirmDialog } from './Modal';
import { useToast } from './Toasts';

const PLACEHOLDER = '<YOUR_TOKEN>';

function Snippet({ title, hint, code }: { title: string; hint?: string; code: string }) {
  return (
    <div className="snippet">
      <div className="snippet-head">
        <div>
          <p className="snippet-title">{title}</p>
          {hint ? <p className="snippet-hint">{hint}</p> : null}
        </div>
        <CopyButton text={code} label={`Copy ${title}`} />
      </div>
      <pre className="code-block" tabIndex={0}>
        {code}
      </pre>
    </div>
  );
}

type Client = 'claude' | 'cursor' | 'inspector';

const CLIENTS: Array<{ id: Client; label: string }> = [
  { id: 'claude', label: 'Claude Desktop' },
  { id: 'cursor', label: 'Cursor' },
  { id: 'inspector', label: 'MCP Inspector' },
];

/** mcp-remote accepts https anywhere and plain http only on this machine. */
function isSecureOrLocal(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  } catch {
    return true;
  }
}

function claudeConfig(url: string, token: string): string {
  const args = ['-y', 'mcp-remote', url, ...(isSecureOrLocal(url) ? [] : ['--allow-http']), '--header', `Authorization: Bearer ${token}`];
  return JSON.stringify({ mcpServers: { twiggy: { command: 'npx', args } } }, null, 2);
}

function cursorConfig(url: string, token: string): string {
  return JSON.stringify({ mcpServers: { twiggy: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
}

function ClientSnippets({ mcpUrl, token }: { mcpUrl: string; token: string }) {
  const [client, setClient] = useState<Client>('claude');
  const groupId = useId();
  return (
    <div className="snippets">
      <div className="tabs tabs-sm" role="tablist" aria-label="MCP client">
        {CLIENTS.map((c) => (
          <button
            key={c.id}
            type="button"
            role="tab"
            id={`${groupId}-${c.id}`}
            aria-selected={client === c.id}
            aria-controls={`${groupId}-panel`}
            className={`tab${client === c.id ? ' tab-on' : ''}`}
            onClick={() => setClient(c.id)}
          >
            {c.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id={`${groupId}-panel`} aria-labelledby={`${groupId}-${client}`} className="snippets-panel">
        {client === 'claude' ? (
          <>
            <Snippet
              title="claude_desktop_config.json"
              hint="Settings → Developer → Edit Config, then restart Claude Desktop. Uses mcp-remote through npx."
              code={claudeConfig(mcpUrl, token)}
            />
            <p className="snippet-note">
              On Windows, if the header arrives mangled, replace it with <code>Authorization:${'{AUTH_HEADER}'}</code> and add{' '}
              <code>"env": {'{ "AUTH_HEADER": "Bearer …" }'}</code> next to <code>args</code>.
            </p>
          </>
        ) : null}
        {client === 'cursor' ? (
          <Snippet title="~/.cursor/mcp.json" hint="Cursor connects to the URL directly and sends the token as a header." code={cursorConfig(mcpUrl, token)} />
        ) : null}
        {client === 'inspector' ? (
          <>
            <Snippet title="Start the Inspector" hint="Opens a local page for trying every tool by hand." code="npx @modelcontextprotocol/inspector" />
            <dl className="kv">
              <div>
                <dt>Transport Type</dt>
                <dd>Streamable HTTP</dd>
              </div>
              <div>
                <dt>URL</dt>
                <dd>
                  <code>{mcpUrl}</code>
                  <CopyButton text={mcpUrl} label="Copy the MCP URL" compact />
                </dd>
              </div>
              <div>
                <dt>Authentication → Bearer Token</dt>
                <dd>
                  <code>{token}</code>
                  <CopyButton text={token} label="Copy the token" compact />
                </dd>
              </div>
            </dl>
          </>
        ) : null}
      </div>
    </div>
  );
}

/**
 * "Connect an MCP client": the same commerce tools Genie uses, exposed to any
 * MCP client with a personal bearer token. A token is displayed exactly once,
 * straight from the response that created it, and is never stored by the app.
 */
export function McpAccess({ mcpUrl }: { mcpUrl: string }) {
  const toast = useToast();
  const [tokens, setTokens] = useState<TokenInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [issued, setIssued] = useState<IssuedToken | null>(null);
  const [revoking, setRevoking] = useState<TokenInfo | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      setTokens(await api.listTokens(signal));
      setLoadError(null);
    } catch (err) {
      if (signal?.aborted) return;
      setLoadError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (creating) return;
    setCreating(true);
    try {
      const created = await api.createToken(label.trim() || 'MCP client');
      setIssued(created);
      setLabel('');
      await load();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setCreating(false);
    }
  };

  const revoke = async () => {
    if (!revoking || revokeBusy) return;
    setRevokeBusy(true);
    try {
      await api.revokeToken(revoking.id);
      if (issued?.id === revoking.id) setIssued(null);
      setTokens((list) => (list ? list.filter((t) => t.id !== revoking.id) : list));
      toast.success(`Token "${revoking.label}" revoked.`);
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setRevokeBusy(false);
      setRevoking(null);
    }
  };

  return (
    <div className="mcp">
      <p className="section-text">
        Twiggy is also a remote MCP server. Give Claude Desktop, Cursor or any MCP client a token and it can search restaurants, build a cart and order with
        the same rules and confirmations as Genie.
      </p>

      <div className="mcp-url">
        <span className="mcp-url-label">Server URL</span>
        <code>{mcpUrl}</code>
        <CopyButton text={mcpUrl} label="Copy the MCP server URL" compact />
      </div>

      <form className="mcp-create" onSubmit={(e) => void create(e)}>
        <label className="field-label" htmlFor="token-label">
          New token
        </label>
        <div className="mcp-create-row">
          <input
            id="token-label"
            className="input"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Label, e.g. Claude Desktop on my laptop"
            maxLength={80}
            disabled={creating}
            autoComplete="off"
          />
          <button type="submit" className="button button-secondary" disabled={creating}>
            {creating ? <Spinner size={14} /> : <KeyIcon size={15} />}
            <span>Create token</span>
          </button>
        </div>
      </form>

      {issued ? (
        <div className="token-once" role="status">
          <div className="token-once-head">
            <AlertIcon size={16} />
            <p>
              <strong>Copy this token now.</strong> It will not be shown again: only a hash of it is stored.
            </p>
          </div>
          <div className="token-value">
            <code>{issued.token}</code>
            <CopyButton text={issued.token} label="Copy the new token" />
          </div>
          <p className="token-once-foot">
            Label: {issued.label}. The snippets below already contain it.{' '}
            <button type="button" className="link" onClick={() => setIssued(null)}>
              I have copied it, hide it
            </button>
          </p>
        </div>
      ) : null}

      <ClientSnippets mcpUrl={issued?.mcp_url ?? mcpUrl} token={issued?.token ?? PLACEHOLDER} />
      {issued ? null : (
        <p className="snippet-note">
          Create a token to fill in <code>{PLACEHOLDER}</code>.
        </p>
      )}

      <div className="tokens">
        <h4 className="tokens-title">Active tokens</h4>
        {loadError ? (
          <p className="field-error" role="alert">
            {loadError}{' '}
            <button type="button" className="link" onClick={() => void load()}>
              Try again
            </button>
          </p>
        ) : tokens === null ? (
          <div className="skeleton-line" role="status" aria-label="Loading tokens" />
        ) : tokens.length === 0 ? (
          <p className="section-text">No tokens yet.</p>
        ) : (
          <ul className="token-list">
            {tokens.map((token) => (
              <li key={token.id} className="token-row">
                <div className="token-main">
                  <span className="token-label">{token.label}</span>
                  <span className="token-meta">
                    Created {dateOnly(token.created_at)} · {token.last_used_at ? `last used ${dateTime(token.last_used_at)}` : 'never used'}
                    {token.expires_at ? ` · expires ${dateOnly(token.expires_at)}` : ''}
                  </span>
                </div>
                <button type="button" className="button button-ghost button-sm button-danger-text" onClick={() => setRevoking(token)}>
                  Revoke
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <ConfirmDialog
        open={revoking !== null}
        title="Revoke this token?"
        message={
          revoking ? (
            <p>
              Any client using <strong>{revoking.label}</strong> will stop working straight away. This cannot be undone.
            </p>
          ) : null
        }
        confirmLabel="Revoke token"
        cancelLabel="Keep it"
        danger
        busy={revokeBusy}
        onConfirm={() => void revoke()}
        onCancel={() => (revokeBusy ? undefined : setRevoking(null))}
      />
    </div>
  );
}
