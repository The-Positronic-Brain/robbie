import { describe, expect, it } from 'vitest';
import { MIN_QUOTE_LENGTH, normaliseStatement, quoteIsGrounded } from './claim-grounding.js';

const source = 'The client confirmed the budget is fixed at 50k.\nDelivery is due on March 1.';

describe('quoteIsGrounded', () => {
  it('accepts a verbatim quotation', () => {
    expect(quoteIsGrounded('the budget is fixed at 50k', source)).toBe(true);
  });

  it('ignores case, whitespace runs, wrapping quotes and trailing punctuation', () => {
    expect(quoteIsGrounded('"The  client confirmed\nthe budget".', source)).toBe(true);
    expect(quoteIsGrounded('Delivery is due on March 1.', source)).toBe(true);
  });

  it('rejects a paraphrase — a paraphrase is not a quotation', () => {
    expect(quoteIsGrounded('the client said the budget cannot change', source)).toBe(false);
  });

  it('rejects a fabricated quotation that sounds right', () => {
    expect(quoteIsGrounded('the budget is fixed at 80k', source)).toBe(false);
  });

  it('rejects a quote too short to ground anything', () => {
    expect(MIN_QUOTE_LENGTH).toBeGreaterThan(5);
    expect(quoteIsGrounded('the client', source)).toBe(false);
  });
});

describe('normaliseStatement', () => {
  it('makes trivially different restatements equal', () => {
    expect(normaliseStatement('The budget is 50k. ')).toBe(
      normaliseStatement('the  budget is 50K'),
    );
  });
});

describe('normaliseStatement and unnamed voices', () => {
  it('reads "Voice 1" and the stored label as the same speaker', () => {
    expect(normaliseStatement('Voice 1 will send the report.')).toBe(
      normaliseStatement('speaker_1 will send the report'),
    );
    expect(normaliseStatement('Voice 1 will go.')).not.toBe(
      normaliseStatement('Voice 11 will go.'),
    );
  });
});
