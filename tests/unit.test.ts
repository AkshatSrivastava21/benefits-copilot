import { describe, expect, it } from 'vitest';
import { ensureCitations, isMedicalAdviceRequest, redactPII } from '../src/agent/guardrails';
import { loadConfig } from '../src/config';
import { chunkMarkdown } from '../src/rag/chunker';
import { HashingEmbedder, tokenize } from '../src/rag/embeddings';
import { backoffMs } from '../src/workflows/queue';
import { claimFlags, missingDocuments, parseJsonObject, type ClaimDraft } from '../src/workflows/claimIntake';

const dot = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i], 0);

describe('chunkMarkdown', () => {
  it('makes one passage per heading and keeps the section title', () => {
    const chunks = chunkMarkdown('# Policy\nIntro text.\n\n## Room rent\nUp to 5,000 a day.\n\n## Empty\n\n## Maternity\nUp to 75,000.');
    expect(chunks.map((c) => c.section)).toEqual(['Policy', 'Room rent', 'Maternity']);
    expect(chunks[1].content).toBe('Up to 5,000 a day.');
  });

  it('splits long sections on sentence boundaries with an overlap', () => {
    const sentence = 'Each sentence in this section describes one covered benefit in some detail. ';
    const chunks = chunkMarkdown(`## Long\n${sentence.repeat(30)}`, 300, 80);
    expect(chunks.length).toBeGreaterThan(3);
    for (const chunk of chunks) {
      expect(chunk.section).toBe('Long');
      expect(chunk.content.length).toBeLessThanOrEqual(300);
    }
    expect(chunks[0].content).toContain(chunks[1].content.slice(0, 30));
  });
});

describe('HashingEmbedder', () => {
  it('is deterministic, unit length and the configured size', async () => {
    const embedder = new HashingEmbedder(384);
    const [a, b] = await embedder.embed(['Room rent limit per day', 'Room rent limit per day']);
    expect(a).toEqual(b);
    expect(a).toHaveLength(384);
    expect(Math.sqrt(dot(a, a))).toBeCloseTo(1, 6);
  });

  it('puts related text closer than unrelated text', () => {
    const embedder = new HashingEmbedder();
    const query = embedder.embedOne('how much room rent is covered per day');
    const room = embedder.embedOne('Room rent is covered up to 5,000 per day for a standard room');
    const maternity = embedder.embedOne('Maternity expenses are covered up to 75,000 per delivery');
    expect(dot(query, room)).toBeGreaterThan(dot(query, maternity));
  });

  it('never returns a zero vector', () => {
    expect(new HashingEmbedder(8).embedOne('the of a')).toEqual([1, 0, 0, 0, 0, 0, 0, 0]);
  });

  it('stems plurals and drops stopwords', () => {
    expect(tokenize('The claims are covered')).toEqual(['claim', 'cover']);
  });
});

describe('guardrails', () => {
  it('redacts emails, PAN, 12-digit ID numbers and mobile numbers', () => {
    const { text, redactions } = redactPII(
      'Mail asha.verma@acme.test, PAN ABCDE1234F, Aadhaar 1234 5678 9012, call +91 9876543210 or 9123456789.',
    );
    expect(text).toBe('Mail [EMAIL], PAN [PAN], Aadhaar [ID_NUMBER], call [PHONE] or [PHONE].');
    expect(redactions).toBe(5);
  });

  it('keeps claim ids, amounts and dates', () => {
    const input = 'Claim CLM-24001 for ₹42,000 admitted on 2026-12-12';
    expect(redactPII(input)).toEqual({ text: input, redactions: 0 });
  });

  it('detects requests for medical advice but not coverage questions', () => {
    expect(isMedicalAdviceRequest('I have a fever, what medicine should I take?')).toBe(true);
    expect(isMedicalAdviceRequest('Is chemotherapy covered as a day-care procedure?')).toBe(false);
  });

  it('appends sources only when passages were used but not cited', () => {
    const passages = [{ ref: 'S1', id: 1, section: 'Room rent', content: '...', score: 0.9 }];
    expect(ensureCitations('Up to 5,000 a day.', passages)).toBe('Up to 5,000 a day.\n\nSources: [S1] Room rent');
    expect(ensureCitations('Up to 5,000 a day [S1].', passages)).toBe('Up to 5,000 a day [S1].');
    expect(ensureCitations('No policy lookup here.', [])).toBe('No policy lookup here.');
  });
});

describe('claim rules', () => {
  const draft = (overrides: Partial<ClaimDraft> = {}): ClaimDraft => ({
    claim_type: 'REIMBURSEMENT',
    hospital: 'Lakeview Hospital',
    admission_date: '2026-12-20',
    amount: 20_000,
    documents: [],
    ...overrides,
  });

  it('lists the reimbursement documents still missing and needs none for cashless', () => {
    expect(missingDocuments(draft({ documents: ['Discharge summary', 'itemised hospital bill', 'lab test reports'] }))).toEqual([
      'payment receipts',
      'prescriptions',
      'cancelled cheque or bank details',
    ]);
    expect(missingDocuments(draft({ claim_type: 'CASHLESS' }))).toEqual([]);
  });

  it('flags amounts above the remaining sum insured, late and future-dated claims', () => {
    const today = new Date('2027-01-10T12:00:00Z');
    expect(claimFlags(draft(), 500_000, 30, today)).toEqual([]);
    expect(claimFlags(draft({ amount: 600_000 }), 500_000, 30, today)).toEqual(['EXCEEDS_REMAINING_SUM_INSURED']);
    expect(claimFlags(draft({ admission_date: '2026-10-01' }), 500_000, 30, today)).toEqual(['POSSIBLY_LATE']);
    expect(claimFlags(draft({ admission_date: '2027-02-01' }), 500_000, 30, today)).toEqual(['ADMISSION_DATE_IN_FUTURE']);
  });

  it('parses JSON wrapped in code fences or prose', () => {
    expect(parseJsonObject('```json\n{"amount": 5}\n```')).toEqual({ amount: 5 });
    expect(parseJsonObject('Here it is: {"a": 1} done')).toEqual({ a: 1 });
    expect(parseJsonObject('no json')).toBeUndefined();
  });
});

describe('queue backoff', () => {
  it('doubles the delay per attempt up to the cap', () => {
    expect([1, 2, 3, 4].map((n) => backoffMs(n, 1000))).toEqual([1000, 2000, 4000, 8000]);
    expect(backoffMs(30, 1000, 60_000)).toBe(60_000);
  });
});

describe('loadConfig', () => {
  it('uses defaults and treats empty variables as unset', () => {
    const config = loadConfig({ LLM_PROVIDER: '', PORT: '' });
    expect(config.llm.provider).toBe('offline');
    expect(config.port).toBe(3000);
    expect(config.embeddings).toMatchObject({ provider: 'local', dim: 384 });
  });

  it('requires a model for real providers and rejects unknown ones', () => {
    expect(() => loadConfig({ LLM_PROVIDER: 'openai' })).toThrow(/LLM_MODEL/);
    expect(() => loadConfig({ LLM_PROVIDER: 'nope' })).toThrow(/LLM_PROVIDER/);
    expect(loadConfig({ LLM_PROVIDER: 'anthropic', LLM_MODEL: 'some-model' }).llm.baseUrl).toBe('https://api.anthropic.com');
  });
});
