import type { Passage } from '../rag/store';

const PII_PATTERNS: Array<[RegExp, string]> = [
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[EMAIL]'],
  [/\b[A-Z]{5}\d{4}[A-Z]\b/g, '[PAN]'],
  [/\b\d{4}\s?\d{4}\s?\d{4}\b/g, '[ID_NUMBER]'],
  [/(?:\+91[\s-]?)?\b[6-9]\d{9}\b/g, '[PHONE]'],
];

/** Masks emails, PAN numbers, 12-digit ID numbers and Indian mobile numbers before text leaves the service. */
export function redactPII(text: string): { text: string; redactions: number } {
  let redactions = 0;
  let out = text;
  for (const [pattern, label] of PII_PATTERNS) {
    out = out.replace(pattern, () => {
      redactions++;
      return label;
    });
  }
  return { text: out, redactions };
}

const MEDICAL_ADVICE =
  /\b(what (medicine|medication|tablet|dose|dosage)|which (medicine|medication|tablet)|should i take|how much .* should i take|diagnose|is it (cancer|serious)|treat my)\b/i;

export const MEDICAL_REFUSAL =
  "I can't give medical advice. Please speak to a doctor, or call emergency services if it is urgent. I can tell you what your policy covers, for example hospitalisation or day-care procedures.";

export function isMedicalAdviceRequest(question: string): boolean {
  return MEDICAL_ADVICE.test(question);
}

/** If the agent used policy passages but cited none, append the sources so every answer stays traceable. */
export function ensureCitations(answer: string, passages: Passage[]): string {
  if (passages.length === 0 || /\[S\d+\]/.test(answer)) return answer;
  return `${answer}\n\nSources: ${passages.map((p) => `[${p.ref}] ${p.section}`).join('; ')}`;
}
