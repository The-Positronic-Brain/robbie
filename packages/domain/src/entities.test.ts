import { describe, expect, it } from 'vitest';
import {
  MAX_ENTITIES_PER_CLAIM,
  cleanEntityName,
  entityIsGrounded,
  entityKey,
  groundedEntities,
} from './entities.js';

const source = 'Mariana met the supplier at the Northwind office in Bogotá on Friday.';

describe('entityKey', () => {
  it('ignores case, accents, spacing and edge punctuation', () => {
    expect(entityKey('  "Bogotá"  ')).toBe(entityKey('bogota'));
    expect(entityKey('Northwind   Office.')).toBe('northwind office');
  });

  it('keeps spelling variants apart: merging names is a person’s call', () => {
    expect(entityKey('Robby')).not.toBe(entityKey('Robbie'));
  });

  it('is empty when nothing usable is left', () => {
    expect(entityKey(' ... ')).toBe('');
  });
});

describe('entityIsGrounded', () => {
  it('finds a name the segment contains, whatever its case or accents', () => {
    expect(entityIsGrounded('bogota', source)).toBe(true);
    expect(entityIsGrounded('Northwind', source)).toBe(true);
  });

  it('matches whole words only', () => {
    expect(entityIsGrounded('Ana', source)).toBe(false);
    expect(entityIsGrounded('North', source)).toBe(false);
  });

  it('refuses a name the segment never mentions', () => {
    expect(entityIsGrounded('Contoso', source)).toBe(false);
  });

  it('refuses one letter and bare numbers', () => {
    expect(entityIsGrounded('M', 'M said hi')).toBe(false);
    expect(entityIsGrounded('2026', 'due in 2026')).toBe(false);
  });
});

describe('groundedEntities', () => {
  it('keeps known kinds that are grounded, once each, and counts the rest', () => {
    const { kept, dropped } = groundedEntities(
      [
        { name: 'Mariana', kind: 'person' },
        { name: 'mariana', kind: 'person' },
        { name: 'Northwind', kind: 'organization' },
        { name: 'Contoso', kind: 'organization' },
        { name: 'Friday', kind: 'date' },
        { name: 42, kind: 'person' },
      ],
      source,
    );
    expect(kept).toEqual([
      { name: 'Mariana', kind: 'person' },
      { name: 'Northwind', kind: 'organization' },
    ]);
    expect(dropped).toBe(3);
  });

  it('caps the number kept per claim', () => {
    const words = Array.from({ length: 12 }, (_, i) => `Place${String.fromCharCode(65 + i)}`);
    const { kept, dropped } = groundedEntities(
      words.map((name) => ({ name, kind: 'place' })),
      words.join(' '),
    );
    expect(kept).toHaveLength(MAX_ENTITIES_PER_CLAIM);
    expect(dropped).toBe(12 - MAX_ENTITIES_PER_CLAIM);
  });

  it('tolerates a missing list', () => {
    expect(groundedEntities(undefined, source)).toEqual({ kept: [], dropped: 0 });
  });
});

describe('cleanEntityName', () => {
  it('trims quotes and caps the length', () => {
    expect(cleanEntityName('“Northwind”')).toBe('Northwind');
    expect(cleanEntityName('x'.repeat(200))).toHaveLength(80);
  });
});
