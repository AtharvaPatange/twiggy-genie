import { useState, type FormEvent } from 'react';
import { ApiError, api, errorMessage } from '../api';
import { inr, parseBudget } from '../format';
import type { CartView, Meta, PublicUser } from '../types';
import { AlertIcon, LogOutIcon, PlugIcon, RefreshIcon, Spinner, UserIcon } from './Icons';
import { McpAccess } from './McpAccess';
import { Modal } from './Modal';
import { AllergenPicker, BudgetInput, CitySelect, DEFAULT_DIETS, DietPicker, Field } from './ProfileFields';
import { useToast } from './Toasts';

interface FormProps {
  user: PublicUser;
  meta: Meta | null;
  onSaved: (user: PublicUser, cart: CartView) => void;
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

function ProfileForm({ user, meta, onSaved }: FormProps) {
  const toast = useToast();
  const [name, setName] = useState(user.name);
  const [city, setCity] = useState(user.city);
  const [address, setAddress] = useState(user.address);
  const [diet, setDiet] = useState<string>(user.diet);
  const [allergens, setAllergens] = useState<string[]>(user.allergens);
  const [budget, setBudget] = useState(user.budget === null ? '' : String(user.budget));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const budgetValue = parseBudget(budget);
  const budgetError = budgetValue === undefined ? 'Enter a whole number of rupees, or leave it blank.' : null;
  const nameError = name.trim().length === 0 ? 'Enter your name.' : null;
  const addressError = address.trim().length < 3 ? 'Enter the address we should deliver to.' : null;
  const dirty =
    name.trim() !== user.name || city !== user.city || address.trim() !== user.address || diet !== user.diet || !sameSet(allergens, user.allergens) || budgetValue !== user.budget;
  const valid = !budgetError && !nameError && !addressError;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || !dirty || !valid || budgetValue === undefined) return;
    setSaving(true);
    setError(null);
    try {
      const result = await api.updateProfile({ name: name.trim(), city, address: address.trim(), diet, allergens, budget: budgetValue });
      onSaved(result.user, result.cart);
      // The server normalises some values (allergen spellings, city names): show what was stored.
      setName(result.user.name);
      setCity(result.user.city);
      setAddress(result.user.address);
      setDiet(result.user.diet);
      setAllergens(result.user.allergens);
      setBudget(result.user.budget === null ? '' : String(result.user.budget));
      toast.success(result.cart.warnings.length ? 'Profile saved. Check your cart: some items no longer fit your profile.' : 'Profile saved.');
    } catch (err) {
      setError(err instanceof ApiError && err.problems.length ? err.problems.join(' · ') : err instanceof ApiError && err.hint ? `${err.message} ${err.hint}` : errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const threshold = meta?.rules.second_confirmation_above;

  return (
    <form className="form" onSubmit={(e) => void save(e)}>
      <Field label="Name" error={nameError}>
        {({ id, describedBy }) => (
          <input id={id} className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} autoComplete="name" aria-describedby={describedBy} disabled={saving} />
        )}
      </Field>
      <div className="field-grid field-grid-city">
        <CitySelect cities={meta?.cities ?? []} value={city} onChange={setCity} disabled={saving} />
        <Field label="Delivery address" error={addressError}>
          {({ id, describedBy }) => (
            <input
              id={id}
              className="input"
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              maxLength={240}
              autoComplete="street-address"
              aria-describedby={describedBy}
              disabled={saving}
            />
          )}
        </Field>
      </div>
      <DietPicker diets={meta?.diets ?? DEFAULT_DIETS} value={diet} onChange={setDiet} disabled={saving} />
      <AllergenPicker allergens={meta?.allergens ?? []} value={allergens} onChange={setAllergens} disabled={saving} />
      <BudgetInput
        value={budget}
        onChange={setBudget}
        error={budgetError}
        disabled={saving}
        hint={
          threshold !== undefined ? `Blank means no budget. Going over it, or above ${inr(threshold)}, needs a second confirmation.` : undefined
        }
      />
      {error ? (
        <div className="form-error" role="alert">
          <AlertIcon size={16} />
          <span>{error}</span>
        </div>
      ) : null}
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={saving || !dirty || !valid}>
          {saving ? <Spinner size={14} /> : null}
          <span>{saving ? 'Saving…' : 'Save changes'}</span>
        </button>
        {dirty && !saving ? <span className="form-dirty">Unsaved changes</span> : null}
      </div>
    </form>
  );
}

interface Props {
  open: boolean;
  onClose: () => void;
  user: PublicUser;
  meta: Meta | null;
  /** A chat turn is streaming: starting a new conversation has to wait. */
  chatBusy: boolean;
  onProfileSaved: (user: PublicUser, cart: CartView) => void;
  onNewConversation: () => Promise<void>;
  onSignOut: () => Promise<void>;
}

export function ProfileDrawer({ open, onClose, user, meta, chatBusy, onProfileSaved, onNewConversation, onSignOut }: Props) {
  const toast = useToast();
  const [working, setWorking] = useState<'reset' | 'signout' | null>(null);

  const newConversation = async () => {
    if (working) return;
    setWorking('reset');
    try {
      await onNewConversation();
      toast.success('Started a new conversation. Your cart and orders are untouched.');
      onClose();
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setWorking(null);
    }
  };

  const signOut = async () => {
    if (working) return;
    setWorking('signout');
    try {
      await onSignOut();
    } catch (err) {
      toast.error(errorMessage(err));
      setWorking(null);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Profile and settings" variant="drawer" subtitle={user.email}>
      <section className="drawer-section" aria-labelledby="profile-heading">
        <h3 id="profile-heading" className="section-title">
          <UserIcon size={17} />
          <span>Your profile</span>
        </h3>
        <p className="section-text">Genie orders within these rules. Changes apply from the next message, and to what is already in your cart.</p>
        <ProfileForm key={user.id} user={user} meta={meta} onSaved={onProfileSaved} />
      </section>

      <section className="drawer-section" aria-labelledby="mcp-heading">
        <h3 id="mcp-heading" className="section-title">
          <PlugIcon size={17} />
          <span>Connect an MCP client</span>
        </h3>
        {meta ? <McpAccess mcpUrl={meta.mcp_url} /> : <p className="section-text">The server details are not available right now. Reload the page to try again.</p>}
      </section>

      <section className="drawer-section" aria-labelledby="session-heading">
        <h3 id="session-heading" className="section-title">
          <RefreshIcon size={17} />
          <span>Conversation and session</span>
        </h3>
        <div className="action-row">
          <div>
            <p className="action-title">New conversation</p>
            <p className="section-text">Clears the chat so Genie starts fresh. Your cart and orders stay as they are.</p>
          </div>
          <button type="button" className="button button-secondary" onClick={() => void newConversation()} disabled={chatBusy || working !== null}>
            {working === 'reset' ? <Spinner size={14} /> : <RefreshIcon size={15} />}
            <span>New conversation</span>
          </button>
        </div>
        <div className="action-row">
          <div>
            <p className="action-title">Sign out</p>
            <p className="section-text">Signed in as {user.email}.</p>
          </div>
          <button type="button" className="button button-ghost" onClick={() => void signOut()} disabled={working !== null}>
            {working === 'signout' ? <Spinner size={14} /> : <LogOutIcon size={15} />}
            <span>Sign out</span>
          </button>
        </div>
        {meta ? (
          <p className="drawer-foot">
            Genie is running on <span className="mono">{meta.genie.provider} / {meta.genie.model}</span>.
          </p>
        ) : null}
      </section>
    </Modal>
  );
}
