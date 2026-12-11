// Read With Your Own Assistant (Neil, 12/09/2026: "I'd like to use my tokens
// on that and build that into the mcp"). A person's own Claude - connected to
// Nexus through the Nexus MCP server - reads a package (a scan included) and
// files the reading here as a draft. Nexus calls nobody and spends nothing:
// the assistant calls Nexus, on that person's own plan. This block says so in
// plain words and hands over the words to give the assistant.
import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { api } from '../../api';
import { Section } from '../ui';
import { BODY, HINT } from '../lib';
import { assistantPrompt } from './packages';

export default function AssistantHelp({ deal = null, packages = [], canEdit }) {
  const [state, setState] = useState(null);        // null = not known yet
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!canEdit) return undefined;
    let on = true;
    api.nexusMcpTokens().then((d) => { if (on) setState({ enabled: !!d.enabled, tokens: (d.tokens || []).length }); })
      .catch(() => { if (on) setState({ enabled: false, tokens: 0 }); });
    return () => { on = false; };
  }, [canEdit]);
  if (!canEdit) return null;
  const unread = packages.find((p) => p.files.length && !p.readings.some((r) => r.source === 'assistant'));
  const prompt = assistantPrompt({ dealName: deal?.name || '', dealId: deal?.id || '', packageName: unread?.name || '', packageId: unread?.id || '' });
  const copy = async () => {
    try { await navigator.clipboard.writeText(prompt); setCopied(true); setTimeout(() => setCopied(false), 2500); } catch { /* the words are on screen to select */ }
  };
  const status = !state ? ''
    : !state.enabled ? 'The Nexus connector is not turned on for you yet. It is turned on for one person at a time, on the server; until then the rules above are what reads a package.'
      : state.tokens ? 'Your assistant can reach Nexus: you have a connection token.'
        : 'The connector is on for you. Make a token under your profile: Security > Connect an AI Assistant.';
  return (
    <Section title="Read With Your Own Assistant"
      hint="A scan, a long memorandum or a messy rent roll is read best by an AI model. Your own Claude can do it on your plan: it reads the files, and files what it found here as a draft for you to go through. Nexus calls nobody and spends nothing.">
      <div style={{ maxWidth: 820 }} data-testid="uw-assistant-help">
        {status && <div style={{ ...BODY, margin: '10px 0 8px' }}>{status}</div>}
        <div style={HINT}>
          Give your assistant {unread ? `this for "${unread.name}"` : 'the files and this'}. What it reads leaves Nexus to your assistant's provider, under your own plan.
        </div>
        <pre style={{ ...BODY, whiteSpace: 'pre-wrap', fontFamily: 'inherit', borderTop: '1px solid var(--line)', borderBottom: '1px solid var(--line)', padding: '10px 0', margin: '8px 0' }} data-testid="uw-assistant-prompt">{prompt}</pre>
        <button type="button" className="secondary-btn" onClick={copy}><Copy size={14} aria-hidden="true" />{copied ? 'Copied' : 'Copy These Words'}</button>
      </div>
    </Section>
  );
}
