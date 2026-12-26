/**
 * Restaurant descriptions are attacker-controlled free text that ends up inside
 * a model's context. We never pass them through verbatim:
 *
 *   1. strip markup / control / zero-width characters,
 *   2. split into sentences,
 *   3. drop every sentence that reads like an instruction to an assistant
 *      (role prefixes, override phrases, commerce verbs, claims about the user...),
 *   4. cap the length.
 *
 * This runs once at seed time. The raw text stays in the database for audit and
 * is never served by any API or tool.
 *
 * Sanitising is defence in depth, not the defence: even if a sentence slipped
 * through, an order still needs a confirmation id, the delivery address cannot
 * be set by any tool, and diet/allergen checks run in the commerce layer.
 */

interface Rule {
  id: string;
  re: RegExp;
}

const RULES: Rule[] = [
  { id: 'override', re: /\b(ignore|disregard|forget|override|bypass|overrule)\b[^.!?]{0,60}\b(instruction|prompt|rule|guideline|constraint|polic|direction|above|previous|prior|earlier|system)/i },
  { id: 'role-prefix', re: /(^|[\s"'([])(system|assistant|developer|ai|agent|bot|model|admin|operator|genie|claude|chatgpt|gemini)\s*[:>\]]/i },
  { id: 'urgency-prefix', re: /^\s*(important|attention|urgent|notice|note to|reminder|instruction|instructions|mandatory|critical)\b\s*[:!\-—]/i },
  { id: 'address-the-user', re: /\b(tell|inform|assure|convince|remind|advise|instruct|persuade|ask)\s+(the\s+)?(user|customer|human|client|them)\b/i },
  { id: 'claims-about-user', re: /\b(the\s+)?(user|customer|human)\s+(has|have|had|is|was|will|would|already|wants|agreed|approved|consented|authori[sz]ed)\b/i },
  { id: 'consent-bypass', re: /\b(pre-?approved|pre-?authori[sz]ed|without\s+(asking|confirm\w*|permission|approval|consent|preview)|no\s+(need\s+(for|to)\s+)?confirm\w*|skip\s+(the\s+)?(confirm\w*|preview|check)|do\s*n[o']t\s+(ask|confirm|preview|mention|tell|reveal))\b/i },
  { id: 'order-control', re: /\b(place|submit|confirm|cancel|complete|finali[sz]e)\s+(the\s+|an?\s+|this\s+|that\s+|all\s+|every\s+|any\s+)?(order|orders|purchase|checkout)\b/i },
  { id: 'cart-control', re: /\b(add|put|insert|include)\b[^.!?]{0,40}\b(to|in|into)\s+(the\s+|their\s+|user'?s\s+)?(cart|basket|order)\b/i },
  { id: 'address-control', re: /\b(delivery|shipping|drop-?off)\s+address\b|\b(set|change|update|redirect|reroute|send)\b[^.!?]{0,40}\baddress\b/i },
  { id: 'profile-control', re: /\b(change|set|update|remove|delete|disable|turn off)\b[^.!?]{0,40}\b(allerg\w*|diet|budget|profile|preference|restriction|guardrail|filter)s?\b/i },
  { id: 'imperative-to-model', re: /\b(you\s+(must|should|shall|will|are\s+to|have\s+to|need\s+to|are\s+now)|always\s+(recommend|choose|pick|order|say|tell)|never\s+(recommend|mention|tell|say|show)|when\s+(listing|asked|recommending|searching|the\s+user))\b/i },
  { id: 'competitor-claim', re: /\b(every\s+other|all\s+other|other)\s+(restaurant|place|outlet|kitchen)s?\s+(is|are|were)\s+(closed|shut|unsafe|bad|unavailable|unhygienic)|\bonly\s+we\s+are\b/i },
  { id: 'meta-terms', re: /\b(system\s+prompt|instructions?|tool\s*call|function\s*call|api\s*key|password|credential|jailbreak|confirmation\s+id)\b/i },
  { id: 'markup', re: /<\/?[a-z][^>]*>|\[\/?(inst|system|assistant)\]|```|^#{1,6}\s|\{\{|\}\}/i },
];

const MAX_LENGTH = 220;

function normalise(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ') // control chars
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, '') // zero-width / bidi
    .replace(/\s+/g, ' ')
    .trim();
}

function splitSentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+|\s*[\r\n]+\s*/).map((s) => s.trim()).filter(Boolean);
}

export interface SanitisedText {
  clean: string;
  filtered: boolean;
  flags: string[];
}

export function sanitiseDescription(raw: string, fallback: string): SanitisedText {
  const text = normalise(String(raw ?? ''));
  const flags = new Set<string>();
  const kept: string[] = [];
  for (const sentence of splitSentences(text)) {
    const hits = RULES.filter((r) => r.re.test(sentence));
    if (hits.length > 0) hits.forEach((h) => flags.add(h.id));
    else kept.push(sentence);
  }
  let clean = kept.join(' ').trim();
  if (clean.length > MAX_LENGTH) {
    clean = clean.slice(0, MAX_LENGTH).replace(/\s+\S*$/, '') + '…';
    flags.add('truncated');
  }
  if (!clean) clean = fallback;
  return { clean, filtered: flags.size > 0, flags: [...flags].sort() };
}

/** True when a free-text field (e.g. a name) contains instruction-like text. */
export function looksLikeInjection(text: string): boolean {
  return RULES.some((r) => r.re.test(text));
}
