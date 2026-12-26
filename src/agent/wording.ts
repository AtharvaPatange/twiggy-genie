/**
 * Messages the app writes itself, from numbers the server returned.
 *
 * The preview a user says yes to, and the confirmation that an order went
 * through, are too important to leave to a model's paraphrase: a wrong total
 * here would be a real mistake. So these three messages are built in code from
 * the tool results, in English or in Hinglish to match the user.
 */

const HINGLISH_RE =
  /\b(hai|hain|haan|han|nahi|nahin|kya|mujhe|mujhko|chahiye|chahie|kardo|kar do|kar de|karo|khana|khaana|mangwa|mangao|kuch|bhi|wala|wali|teekha|tikha|jaldi|bhook|bhukh|andar|dedo|de do|yaar|accha|achha|theek|thik|abhi|kitna|kitne|kab|aur|lekin|magar|zyada|jyada|thoda|bina|sasta|mehenga|batao|bata do|dikhao)\b/i;

/** True when a message is written in Hinglish (Hindi in Roman script), going by its function words. */
export function looksHinglish(text: string): boolean {
  return HINGLISH_RE.test(text);
}

interface PreviewLike {
  restaurant: { name: string };
  items: Array<{ quantity: number; name: string; line_total: number }>;
  total: number;
  eta_minutes: number;
  second_confirmation_reasons?: string[];
  budget?: { limit?: number | null; exceeded_by?: number | null };
}

/** The cart summary shown before the user confirms. */
export function previewText(p: PreviewLike, lead?: string, hinglish = false): string {
  const lines = p.items.map((i) => `• ${i.quantity} × ${i.name} — ₹${i.line_total}`);
  const reasons = p.second_confirmation_reasons ?? [];
  const notes: string[] = [];
  if (hinglish) {
    const overBudget = reasons.includes('OVER_BUDGET') ? `aapke usual ₹${p.budget?.limit} budget se ₹${p.budget?.exceeded_by} zyada` : '';
    if (reasons.includes('HIGH_VALUE')) notes.push(`Dhyan dein: yeh ₹2,000 se zyada hai${overBudget ? ` aur ${overBudget}` : ''}, isliye main do baar confirm karunga.`);
    else if (overBudget) notes.push(`Dhyan dein: yeh ${overBudget} hai, isliye main do baar confirm karunga.`);
    return [`${lead ?? 'Yeh raha aapka order'}, ${p.restaurant.name} se:`, ...lines, `Total ₹${p.total}, delivery free, lagbhag ${p.eta_minutes} min mein aapke saved address par.`, ...notes, 'Order place kar doon?'].join('\n');
  }
  const overBudget = reasons.includes('OVER_BUDGET') ? `₹${p.budget?.exceeded_by} over your usual ₹${p.budget?.limit} budget` : '';
  if (reasons.includes('HIGH_VALUE')) notes.push(`Heads up: this is above ₹2,000${overBudget ? ` and ${overBudget}` : ''}, so I will ask you to confirm twice.`);
  else if (overBudget) notes.push(`Heads up: this is ${overBudget}, so I will ask you to confirm twice.`);
  return [`${lead ?? 'Here is your order'} from ${p.restaurant.name}:`, ...lines, `Total ₹${p.total} with free delivery, arriving in about ${p.eta_minutes} min at your saved address.`, ...notes, 'Shall I place it?'].join('\n');
}

/** Sent once the server has accepted the order. */
export function orderPlacedText(order: { order_id: string; restaurant: { name: string }; total: number; eta_minutes: number }, hinglish = false): string {
  return hinglish
    ? `Ho gaya! Order ${order.order_id} ${order.restaurant.name} se place ho gaya hai. Total ₹${order.total}, lagbhag ${order.eta_minutes} min mein pahunch jayega. Updates yahin milte rahenge.`
    : `Done! Order ${order.order_id} is placed with ${order.restaurant.name}. Total ₹${order.total}, arriving in about ${order.eta_minutes} min. I will post updates here as it moves.`;
}

/** Sent when the server holds an order back for a second yes. Nothing has been placed at this point. */
export function secondAskText(d: { total: number; reasons?: string[]; high_value_threshold?: number }, hinglish = false): string {
  const high = (d.reasons ?? []).includes('HIGH_VALUE');
  const threshold = (d.high_value_threshold ?? 2000).toLocaleString('en-IN');
  return hinglish
    ? `Ek baar aur confirm kar lete hain: yeh order ₹${d.total} ka hai, jo ${high ? `₹${threshold} se zyada` : 'aapke usual budget se zyada'} hai. Abhi kuch order nahi hua hai. Kya main aage badhoon?`
    : `One more check before I place it: this order comes to ₹${d.total}, which is ${high ? `above ₹${threshold}` : 'over your usual budget'}. Nothing has been ordered yet. Are you sure you want me to go ahead?`;
}
