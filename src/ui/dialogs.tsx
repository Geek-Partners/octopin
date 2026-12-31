import { Check, Copy } from 'lucide-react';
import { useRef, useState } from 'react';
import type { AppConfig, VersionMeta } from '../shared/types.ts';
import { Button, Dialog, inputClass, onMac, useSave } from './kit.tsx';

interface PublishProps {
  next: number;
  openCount: number;
  onPublish: (label: string, carryOpen: boolean) => Promise<VersionMeta>;
  onClose: () => void;
}

export function PublishDialog({ next, openCount, onPublish, onClose }: PublishProps) {
  const [label, setLabel] = useState('');
  const [carryOpen, setCarryOpen] = useState(true);
  const { busy, submit, problem } = useSave(() => onPublish(label.trim(), carryOpen));
  return (
    <Dialog title={`Publish v${next}`} onClose={onClose}>
      <form onSubmit={submit}>
        <p className="mb-4">Saves a copy of the draft that no longer changes.</p>
        <label className="block">
          <span className="mb-1.5 block text-muted">Label (optional)</span>
          <input data-first dir="auto" maxLength={120} className={inputClass} value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <label className="mt-4 flex items-center gap-2">
          <input type="checkbox" className="size-4 accent-accent" checked={carryOpen} onChange={(e) => setCarryOpen(e.target.checked)} />
          Keep open comments on the draft{openCount > 0 && ` (${openCount})`}
        </label>
        {problem}
        <div className="mt-5 flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" look="primary" disabled={busy}>Publish</Button>
        </div>
      </form>
    </Dialog>
  );
}

export function ConnectDialog({ mcp, onClose }: { mcp: AppConfig['mcp']; onClose: () => void }) {
  const command = `claude mcp add --transport http octopin ${mcp.url} --header "Authorization: Bearer ${mcp.token}"`;
  const text = useRef<HTMLElement>(null);
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      setCopied('yes');
    } catch {
      window.getSelection()?.selectAllChildren(text.current!);
      setCopied('failed');
    }
  };
  return (
    <Dialog title="Connect Claude" onClose={onClose}>
      <p className="mb-3">Run this once in a terminal. Claude can then design here, read the comments and answer them.</p>
      <code ref={text} className="block rounded-ui border border-line bg-canvas p-3 font-mono text-xs leading-5 break-words select-text">{command}</code>
      <div className="mt-5 flex items-center justify-between gap-3">
        <span className="text-muted">
          {copied === 'failed' ? `Press ${onMac ? 'Cmd' : 'Ctrl'}+C to copy.` : 'It holds a private key; do not share it.'}
        </span>
        <Button data-first look="primary" onClick={copy}>
          {copied === 'yes' ? <Check size={15} /> : <Copy size={15} />}
          {copied === 'yes' ? 'Copied' : 'Copy'}
        </Button>
      </div>
    </Dialog>
  );
}
