import { memo, useId, useState } from 'react';
import { durationMs, plural, pretty } from '../format';
import type { ToolStep } from '../types';
import { BlockIcon, CheckIcon, ChevronIcon, Spinner } from './Icons';

function StepStatus({ step }: { step: ToolStep }) {
  if (step.running) return <Spinner size={14} label="Running" />;
  if (step.ok) {
    return (
      <span className="step-status step-status-ok" role="img" aria-label="Done">
        <CheckIcon size={12} />
      </span>
    );
  }
  return (
    <span className="step-status step-status-blocked" role="img" aria-label="Blocked">
      <BlockIcon size={12} />
    </span>
  );
}

function Step({ step }: { step: ToolStep }) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const hasArgs = Object.keys(step.args).length > 0;
  return (
    <li className={`step${step.running ? ' step-running' : step.ok ? '' : ' step-blocked'}`}>
      <button type="button" className="step-row" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((v) => !v)}>
        <span className="step-icon">
          <StepStatus step={step} />
        </span>
        <span className="step-main">
          <span className="step-label">{step.label}</span>
          {step.summary ? <span className="step-summary">{step.summary}</span> : null}
        </span>
        <span className="step-meta">
          {step.code ? <span className="badge badge-warn badge-code">{step.code}</span> : null}
          {step.running ? null : <span className="step-ms num">{durationMs(step.ms)}</span>}
          <ChevronIcon size={14} open={open} />
        </span>
      </button>
      {open ? (
        <div className="step-detail" id={panelId}>
          <div className="step-detail-head">
            <span className="mono">{step.name}</span>
            <span>Tool call, exactly as it ran</span>
          </div>
          <p className="step-detail-label">Arguments</p>
          <pre className="code-block" tabIndex={0}>
            {hasArgs ? pretty(step.args) : '{}'}
          </pre>
          <p className="step-detail-label">Result</p>
          <pre className="code-block" tabIndex={0}>
            {step.running ? 'Waiting for the result…' : step.result === undefined ? 'No result was returned.' : pretty(step.result)}
          </pre>
        </div>
      ) : null}
    </li>
  );
}

interface Props {
  steps: ToolStep[];
  /** The turn is still streaming: the list stays open so each step is visible as it happens. */
  running: boolean;
}

/**
 * Every tool call Genie made for a reply: what it did, how it went and how
 * long it took, with the raw arguments and result one click away.
 */
export const ToolSteps = memo(function ToolSteps({ steps, running }: Props) {
  // null = automatic (open while running, collapsed once done); a click pins the choice.
  const [pinned, setPinned] = useState<boolean | null>(null);
  const listId = useId();
  if (steps.length === 0) return null;

  const open = pinned ?? running;
  const blocked = steps.filter((s) => !s.running && !s.ok).length;
  const totalMs = steps.reduce((sum, s) => sum + (s.running ? 0 : s.ms), 0);
  const active = steps.find((s) => s.running);

  return (
    <div className="steps">
      <button type="button" className="steps-toggle" aria-expanded={open} aria-controls={listId} onClick={() => setPinned(!open)}>
        <ChevronIcon size={14} open={open} />
        {running ? (
          <>
            <Spinner size={12} />
            <span className="steps-toggle-text">{active ? `${active.label}…` : 'Working…'}</span>
          </>
        ) : (
          <span className="steps-toggle-text">
            {plural(steps.length, 'step')}
            <span className="steps-toggle-dim"> · {durationMs(totalMs)}</span>
          </span>
        )}
        {blocked > 0 ? <span className="badge badge-warn">{blocked} blocked</span> : null}
      </button>
      {open ? (
        <ol className="steps-list" id={listId}>
          {steps.map((step) => (
            <Step key={step.id} step={step} />
          ))}
        </ol>
      ) : null}
    </div>
  );
});
