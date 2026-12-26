import { memo } from 'react';
import { dietLabel, dietMark } from '../format';
import type { Meta, PublicUser } from '../types';
import { FoodMark, GenieMark, InfoIcon, PinIcon, SparkIcon } from './Icons';

interface Props {
  user: PublicUser;
  meta: Meta | null;
  onOpenProfile: () => void;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  const letters = parts.length > 1 ? `${[...parts[0]!][0] ?? ''}${[...parts[parts.length - 1]!][0] ?? ''}` : ([...(parts[0] ?? '')][0] ?? '');
  return letters.toUpperCase() || '?';
}

export const Header = memo(function Header({ user, meta, onOpenProfile }: Props) {
  return (
    <>
      <header className="header">
        <div className="brand">
          <GenieMark size={32} />
          <div className="brand-text">
            <span className="brand-name">Genie</span>
            <span className="brand-by">by {meta?.name ?? 'Twiggy'}</span>
          </div>
        </div>

        <div className="header-context">
          <span className="chip chip-static" title={`Delivering in ${user.city}`}>
            <PinIcon size={14} />
            <span className="chip-text">{user.city}</span>
          </span>
          <span className="chip chip-static" title={`Diet: ${dietLabel(user.diet)}`}>
            <FoodMark type={dietMark(user.diet)} />
            <span className="chip-text">{dietLabel(user.diet)}</span>
          </span>
          {meta ? (
            <span className={`chip chip-static chip-model${meta.genie.offline ? ' chip-offline' : ''}`} title={meta.genie.offline ? 'Offline rule-based engine' : 'The model behind Genie'}>
              <SparkIcon size={13} />
              <span className="chip-text mono">
                {meta.genie.provider} / {meta.genie.model}
              </span>
            </span>
          ) : null}
        </div>

        <button type="button" className="avatar-button" onClick={onOpenProfile} aria-label={`Profile and settings for ${user.name}`} aria-haspopup="dialog">
          <span className="avatar" aria-hidden="true">
            {initials(user.name)}
          </span>
          <span className="avatar-name">{user.name.trim().split(/\s+/)[0]}</span>
        </button>
      </header>

      {meta?.genie.offline ? (
        <div className="banner" role="note">
          <InfoIcon size={15} />
          <span>Offline rule-based engine: set an LLM API key for the full agent</span>
        </div>
      ) : null}
    </>
  );
});
