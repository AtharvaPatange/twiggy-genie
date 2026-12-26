import { useId, type ReactNode } from 'react';
import { allergenLabel, dietHint, dietLabel, dietMark } from '../format';
import { CheckIcon, FoodMark } from './Icons';

/** The diets the app offers when /api/meta has not said otherwise. */
export const DEFAULT_DIETS = ['veg', 'jain', 'eggetarian', 'nonveg'];

interface FieldProps {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  children: (ids: { id: string; describedBy: string | undefined }) => ReactNode;
}

/** A labelled form control with an optional hint and error line, wired up for screen readers. */
export function Field({ label, hint, error, children }: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className={`field${error ? ' field-invalid' : ''}`}>
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {children({ id, describedBy })}
      {hint ? (
        <p className="field-hint" id={hintId}>
          {hint}
        </p>
      ) : null}
      {error ? (
        <p className="field-error" id={errorId}>
          {error}
        </p>
      ) : null}
    </div>
  );
}

interface DietPickerProps {
  diets: string[];
  value: string;
  onChange: (diet: string) => void;
  disabled?: boolean;
}

export function DietPicker({ diets, value, onChange, disabled }: DietPickerProps) {
  const name = useId();
  const options = diets.length ? diets : DEFAULT_DIETS;
  // A profile can hold a diet the picker does not list (e.g. set through the API): keep it selectable.
  const all = options.includes(value) ? options : [...options, value];
  return (
    <fieldset className="field fieldset" disabled={disabled}>
      <legend className="field-label">Diet</legend>
      <div className="segmented">
        {all.map((diet) => (
          <label key={diet} className={`segment${diet === value ? ' segment-on' : ''}`}>
            <input type="radio" className="visually-hidden" name={name} value={diet} checked={diet === value} onChange={() => onChange(diet)} />
            <FoodMark type={dietMark(diet)} />
            <span>{dietLabel(diet)}</span>
          </label>
        ))}
      </div>
      {dietHint(value) ? <p className="field-hint">{dietHint(value)}. Genie never adds a dish that breaks it.</p> : null}
    </fieldset>
  );
}

interface AllergenPickerProps {
  allergens: string[];
  value: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  hint?: string;
}

export function AllergenPicker({ allergens, value, onChange, disabled, hint }: AllergenPickerProps) {
  // Allergens already on the profile that are not in the standard list (free text) still get a chip.
  const all = [...allergens, ...value.filter((a) => !allergens.includes(a))];
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((a) => a !== id) : [...value, id]);
  return (
    <fieldset className="field fieldset" disabled={disabled}>
      <legend className="field-label">Allergens to avoid</legend>
      <div className="chip-row">
        {all.map((id) => {
          const on = value.includes(id);
          return (
            <label key={id} className={`chip chip-check${on ? ' chip-on' : ''}`}>
              <input type="checkbox" className="visually-hidden" checked={on} onChange={() => toggle(id)} />
              {on ? <CheckIcon size={13} /> : null}
              <span>{allergenLabel(id)}</span>
            </label>
          );
        })}
      </div>
      <p className="field-hint">{hint ?? 'Dishes containing these are blocked in code, whatever the assistant says.'}</p>
    </fieldset>
  );
}

interface CitySelectProps {
  cities: string[];
  value: string;
  onChange: (city: string) => void;
  disabled?: boolean;
}

export function CitySelect({ cities, value, onChange, disabled }: CitySelectProps) {
  const options = value && !cities.includes(value) ? [value, ...cities] : cities;
  return (
    <Field label="City">
      {({ id }) => (
        <select id={id} className="input select" value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled} autoComplete="address-level2">
          {options.map((city) => (
            <option key={city} value={city}>
              {city}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

interface BudgetInputProps {
  value: string;
  onChange: (text: string) => void;
  error?: string | null;
  disabled?: boolean;
  /** Explains what the budget does; the default mentions the second confirmation. */
  hint?: string;
}

export function BudgetInput({ value, onChange, error, disabled, hint }: BudgetInputProps) {
  return (
    <Field label="Default budget per order" hint={hint ?? 'Leave blank for no budget. Going over it needs a second confirmation.'} error={error}>
      {({ id, describedBy }) => (
        <div className="input-affix">
          <span className="input-prefix" aria-hidden="true">
            ₹
          </span>
          <input
            id={id}
            className="input num"
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={7}
            placeholder="No budget"
            value={value}
            onChange={(e) => onChange(e.target.value.replace(/[^\d]/g, ''))}
            aria-describedby={describedBy}
            aria-invalid={error ? true : undefined}
            disabled={disabled}
            autoComplete="off"
          />
        </div>
      )}
    </Field>
  );
}
