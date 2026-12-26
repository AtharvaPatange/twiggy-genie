import { secondPerson } from '../format';
import type { Guardrail } from '../types';
import { ShieldIcon } from './Icons';

/**
 * The safety rules, visibly doing their job: each entry is something the
 * server refused (an allergen, a closed restaurant, a missing confirmation).
 */
export function GuardrailNotices({ guardrails }: { guardrails: Guardrail[] }) {
  if (guardrails.length === 0) return null;
  return (
    <ul className="guardrails" aria-label="Safety checks">
      {guardrails.map((g, index) => (
        <li key={`${g.code}-${index}`} className="guardrail">
          <span className="guardrail-icon">
            <ShieldIcon size={15} />
          </span>
          <span className="guardrail-text">
            <strong>Blocked:</strong> {secondPerson(g.message)}
          </span>
          <span className="badge badge-code">{g.code}</span>
        </li>
      ))}
    </ul>
  );
}
