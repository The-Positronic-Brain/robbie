import { describe, expect, it } from 'vitest';
import { planRereading, type NewReading, type PriorClaim } from './rereading.js';

const HEARD =
  'Para Halcion las partes grandes de las alas ya se están imprimiendo, pero agrega un ' +
  'recordatorio de que mañana debo ir al otro apartamento de Lucia a recoger el cortador de ' +
  'alambre caliente.';
const FIXED = HEARD.replace('Halcion', 'Halcyon');
const WINGS = 'Las partes grandes de las alas de Halcion ya se están imprimiendo.';
const CUTTER =
  'Mañana debo ir al otro apartamento de Lucia a recoger el cortador de alambre caliente.';

const claim = (over: Partial<PriorClaim> & { id: string }): PriorClaim => ({
  standing: 'undecided',
  statement: WINGS,
  passages: [{ segmentId: 's1', excerpt: 'Para Halcion las partes grandes de las alas' }],
  readFrom: HEARD,
  ...over,
});
const reading = (statement: string, quote: string, segmentId = 's1'): NewReading => ({
  statement,
  quote,
  segmentId,
});
const newWings = reading(
  WINGS.replace('Halcion', 'Halcyon'),
  'Para Halcyon las partes grandes de las alas',
);
const newCutter = reading(CUTTER, 'debo ir al otro apartamento de Lucia');
const cutter = claim({
  id: 'cutter',
  statement: CUTTER,
  passages: [{ segmentId: 's1', excerpt: 'debo ir al otro apartamento de Lucia' }],
});
const now = new Map([['s1', FIXED]]);

describe('the second reading of a corrected note', () => {
  it('replaces the misheard proposal and keeps the one that says the same', () => {
    const plan = planRereading([claim({ id: 'wings' }), cutter], [newWings, newCutter], now);
    expect(plan.undecided).toEqual([
      { id: 'wings', fate: 'superseded', by: 0 },
      { id: 'cutter', fate: 'kept', by: 1 },
    ]);
    expect(plan.readings).toEqual([
      { propose: true, same: null, correctionOf: null },
      { propose: false, same: 'cutter', correctionOf: null },
    ]);
  });

  it('keeps the id even when the model words the untouched one another way', () => {
    const plan = planRereading(
      [claim({ id: 'wings' }), cutter],
      [
        newWings,
        reading(
          'Mañana debo recoger el cortador de alambre caliente en el otro apartamento de Lucia.',
          'debo ir al otro apartamento de Lucia a recoger el cortador',
        ),
      ],
      now,
    );
    expect(plan.undecided[1]).toEqual({ id: 'cutter', fate: 'kept', by: 1 });
  });

  it('does not take a second claim from the same sentence for the first', () => {
    const plan = planRereading(
      [claim({ id: 'wings', passages: [{ segmentId: 's1', excerpt: HEARD }] })],
      [reading(CUTTER, FIXED)],
      now,
    );
    // It is stale, so it goes, and what the same line says now is the nearest thing to point at.
    expect(plan.readings[0]).toMatchObject({ propose: true, correctionOf: null });
    expect(plan.undecided).toEqual([{ id: 'wings', fate: 'superseded', by: 0 }]);
  });

  it('leaves everything when the reading found nothing', () => {
    const plan = planRereading([claim({ id: 'wings' }), cutter], [], now);
    expect(plan.undecided.map((u) => u.fate)).toEqual(['left', 'left']);
  });

  it('leaves a proposal the reading missed when its own words still stand', () => {
    const plan = planRereading([claim({ id: 'wings' }), cutter], [newWings], now);
    expect(plan.undecided[1]).toEqual({ id: 'cutter', fate: 'left', by: null });
  });

  it('leaves a stale proposal when nothing in the reading can stand in its place', () => {
    const plan = planRereading(
      [claim({ id: 'wings' })],
      [reading('Ines booked the hangar.', 'Ines booked the hangar', 's2')],
      new Map([
        ['s1', FIXED],
        ['s2', 'Ines booked the hangar.'],
      ]),
    );
    expect(plan.undecided).toEqual([{ id: 'wings', fate: 'left', by: null }]);
    expect(plan.readings[0]).toMatchObject({ propose: true });
  });

  it('replaces a claim citing an untouched line that uses the misheard name', () => {
    const lines = new Map([
      ['s1', 'The Halcyon wings are nearly done.'],
      ['s2', 'It ships from Porto on Friday.'],
    ]);
    const plan = planRereading(
      [
        claim({
          id: 'ships',
          statement: 'Halcion ships from Porto on Friday.',
          passages: [{ segmentId: 's2', excerpt: 'It ships from Porto on Friday' }],
          readFrom: 'The Halcion wings are nearly done.\nIt ships from Porto on Friday.',
        }),
      ],
      [reading('Halcyon ships from Porto on Friday.', 'It ships from Porto on Friday', 's2')],
      lines,
    );
    expect(plan.undecided).toEqual([{ id: 'ships', fate: 'superseded', by: 0 }]);
  });
});

describe('what a person decided', () => {
  it('an accepted claim is offered its new wording, and is never a subject', () => {
    const plan = planRereading(
      [claim({ id: 'wings', standing: 'accepted' }), { ...cutter, standing: 'accepted' }],
      [newWings, newCutter],
      now,
    );
    expect(plan.undecided).toEqual([]);
    expect(plan.readings).toEqual([
      { propose: true, same: null, correctionOf: 'wings' },
      { propose: false, same: 'cutter', correctionOf: null },
    ]);
  });

  it('offers a correction when the change is an added word outside the quotation', () => {
    const plan = planRereading(
      [
        claim({
          id: 'ship',
          standing: 'accepted',
          statement: 'The order ships on Friday.',
          passages: [{ segmentId: 's1', excerpt: 'on Friday from Porto' }],
          readFrom: 'The order ships on Friday from Porto.',
        }),
      ],
      [reading('The order never ships on Friday.', 'on Friday from Porto')],
      new Map([['s1', 'The order never ships on Friday from Porto.']]),
    );
    expect(plan.readings[0]).toMatchObject({ propose: true, correctionOf: 'ship' });
  });

  it('a refused claim is not proposed again, but a new wording of it is a new question', () => {
    const plan = planRereading(
      [claim({ id: 'wings', standing: 'declined' }), { ...cutter, standing: 'declined' }],
      [newWings, newCutter],
      now,
    );
    expect(plan.readings).toEqual([
      { propose: true, same: null, correctionOf: null },
      { propose: false, same: 'cutter', correctionOf: null },
    ]);
  });

  it('a different claim that shares words with an accepted one is still proposed', () => {
    const text = 'Ines pays rent on the first. Ines pays insurance on the first. Halcyon flies.';
    const plan = planRereading(
      [
        claim({
          id: 'rent',
          standing: 'accepted',
          statement: 'Ines pays rent on the first.',
          passages: [{ segmentId: 's1', excerpt: 'Ines pays rent on the first' }],
          readFrom: text.replace('Halcyon', 'Halcion'),
        }),
      ],
      [reading('Ines pays insurance on the first.', 'Ines pays insurance')],
      new Map([['s1', text]]),
    );
    expect(plan.readings[0]).toEqual({ propose: true, same: null, correctionOf: null });
  });
});
