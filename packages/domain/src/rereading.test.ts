import { describe, expect, it } from 'vitest';
import { planRereading, type NewReading, type PriorClaim } from './rereading.js';

/** A note, one line per text; `Ines: text` says who spoke. */
const say = (...texts: string[]) =>
  new Map(
    texts.map((text, i) => {
      const [, speaker = null, content = text] = /^(\w+): (.*)$/.exec(text) ?? [];
      return [`s${i + 1}`, { content, speaker }] as const;
    }),
  );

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
  readFrom: say(HEARD),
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
const now = say(FIXED);

describe('the second reading of a corrected note', () => {
  it('replaces the misheard proposal and keeps the one that says the same', () => {
    const plan = planRereading([claim({ id: 'wings' }), cutter], [newWings, newCutter], now);
    expect(plan.undecided).toEqual([
      { id: 'wings', fate: 'superseded', by: 0, marked: false },
      { id: 'cutter', fate: 'kept', by: 1, marked: false },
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
    expect(plan.undecided[1]).toEqual({ id: 'cutter', fate: 'kept', by: 1, marked: false });
  });

  it('leaves everything when the reading found nothing', () => {
    const plan = planRereading([claim({ id: 'wings' }), cutter], [], now);
    expect(plan.undecided.map((u) => u.fate)).toEqual(['left', 'left']);
  });

  it('leaves a proposal the reading missed when its own words still stand', () => {
    const plan = planRereading([claim({ id: 'wings' }), cutter], [newWings], now);
    expect(plan.undecided[1]).toEqual({
      id: 'cutter',
      fate: 'left',
      by: null,
      marked: true,
    });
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
          readFrom: say('The order ships on Friday from Porto.'),
        }),
      ],
      [reading('The order never ships on Friday.', 'on Friday from Porto')],
      say('The order never ships on Friday from Porto.'),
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
          readFrom: say(text.replace('Halcyon', 'Halcion')),
        }),
      ],
      [reading('Ines pays insurance on the first.', 'Ines pays insurance')],
      say(text),
    );
    expect(plan.readings[0]).toEqual({ propose: true, same: null, correctionOf: null });
  });
});

describe('when it is not certain that two claims are one', () => {
  const one = (statement: string, excerpt: string, readFrom: PriorClaim['readFrom'], line = 's1') =>
    claim({ id: 'old', statement, passages: [{ segmentId: line, excerpt }], readFrom });
  const verdict = (old: PriorClaim, next: NewReading, lines: PriorClaim['readFrom']) => {
    const plan = planRereading([old], [next], lines);
    return { ...plan.undecided[0], proposed: plan.readings[0]!.propose };
  };
  const BOTH = { fate: 'left', by: null, marked: true, proposed: true };

  it('a repeated claim keeps its warning when the correction may have reversed it', () => {
    expect(
      verdict(
        one('Alice will pay.', 'Alice will', say('Alice will pay')),
        reading('Alice will pay.', 'Alice will'),
        say('Alice will not pay'),
      ),
    ).toMatchObject({ fate: 'kept', marked: true, proposed: false });
  });

  it('never retires a proposal from a line that was not corrected', () => {
    const before = say('The Halcion wings are nearly done.', 'It ships from Porto on Friday.');
    const after = say('The Halcyon wings are nearly done.', 'It ships from Porto on Friday.');
    expect(
      verdict(
        one('Halcion ships from Porto on Friday.', 'It ships from Porto on Friday', before, 's2'),
        reading('Halcyon ships from Porto on Friday.', 'It ships from Porto on Friday', 's2'),
        after,
      ),
    ).toMatchObject(BOTH);
  });

  it('never retires one for a claim from another line', () => {
    const before = say('Halcion ships on Friday.', 'Remember the wings.');
    const after = say('Halcyon ships on Friday.', 'Remember the Halcyon wings ship on Friday.');
    expect(
      verdict(
        one('Halcion ships on Friday.', 'Halcion ships on Friday', before),
        reading('Halcyon wings ship on Friday.', 'Halcyon wings ship on Friday', 's2'),
        after,
      ),
    ).toMatchObject(BOTH);
  });

  it.each([
    ['a person', 'Ines pays Halcion 50 on Monday.', 'Lucia pays Halcyon 50 on Monday.'],
    ['a number', 'Ines pays Halcion 50 on Monday.', 'Ines pays Halcyon 60 on Monday.'],
    ['a date', 'Ines pays Halcion 50 on Monday.', 'Ines pays Halcyon 50 on Tuesday.'],
    ['a negation', 'Ines pays Halcion 50 on Monday.', 'Ines never pays Halcyon 50 on Monday.'],
  ])('keeps both when they differ in %s the correction did not touch', (_, old, next) => {
    const text = (name: string) =>
      `Ines pays ${name} 50 on Monday and Lucia never pays before 60 on Tuesday`;
    expect(
      verdict(
        one(old, text('Halcion'), say(text('Halcion'))),
        reading(next, text('Halcyon')),
        say(text('Halcyon')),
      ),
    ).toMatchObject(BOTH);
  });

  it('keeps both when the people changed places', () => {
    const line = 'Ines owes Lucia and Lucia owes Ines, says Porto';
    expect(
      verdict(
        one('Ines owes Lucia.', line, say(line)),
        reading('Lucia owes Ines.', line),
        say(line),
      ),
    ).toMatchObject(BOTH);
  });

  it('replaces when each decisive difference is the correction itself', () => {
    expect(
      verdict(
        one(
          'speaker_1 pays 15 for the hangar on Monday.',
          'I pay 15 on Monday',
          say('speaker_1: I pay 15 on Monday'),
        ),
        reading('Ines pays 50 for the hangar on Monday.', 'I pay 50 on Monday'),
        say('Ines: I pay 50 on Monday'),
      ),
    ).toMatchObject({ fate: 'superseded', by: 0, proposed: true });
  });

  it('withdraws a new wording when the correction is undone', () => {
    const plan = planRereading(
      [
        claim({ id: 'accepted', standing: 'accepted' }),
        claim({
          id: 'offered',
          statement: newWings.statement,
          passages: [{ segmentId: 's1', excerpt: newWings.quote }],
          readFrom: say(FIXED),
        }),
      ],
      [reading(WINGS, 'Para Halcion las partes grandes de las alas')],
      say(HEARD),
    );
    expect(plan.readings[0]).toMatchObject({ propose: false, same: 'accepted' });
    expect(plan.undecided).toEqual([{ id: 'offered', fate: 'superseded', by: 0, marked: false }]);
  });

  it('leaves a stale proposal when the line now yields only something else', () => {
    const plan = planRereading([claim({ id: 'wings' })], [newCutter], now);
    expect(plan.undecided).toEqual([{ id: 'wings', fate: 'left', by: null, marked: true }]);
    expect(plan.readings[0]).toMatchObject({ propose: true, correctionOf: null });
  });
});

describe('the second reading once a voice has a name', () => {
  const SAID = 'I will send the signed report to Meridian on Friday.';
  const heard = say(`speaker_1: ${SAID}`);
  const spokenBy = (statement: string, id = 'report'): PriorClaim =>
    claim({ id, statement, passages: [{ segmentId: 's1', excerpt: SAID }], readFrom: heard });

  // "Voice 1" is how the model is shown `speaker_1`; older proposals say the label itself.
  for (const label of ['Voice 1', 'speaker_1']) {
    it(`replaces a proposal that says "${label}"`, () => {
      const plan = planRereading(
        [spokenBy(`${label} will send the signed report to Meridian on Friday.`)],
        [reading('Ines will send the signed report to Meridian on Friday.', SAID)],
        say(`Ines: ${SAID}`),
      );
      expect(plan.undecided).toEqual([{ id: 'report', fate: 'superseded', by: 0, marked: false }]);
    });
  }

  it('replaces one that names the voice in the middle of the sentence', () => {
    const plan = planRereading(
      [spokenBy('On Friday Voice 1 will send the signed report to Meridian.')],
      [reading('On Friday Ines will send the signed report to Meridian.', SAID)],
      say(`Ines: ${SAID}`),
    );
    expect(plan.undecided).toEqual([{ id: 'report', fate: 'superseded', by: 0, marked: false }]);
  });

  it('keeps one in mid-sentence that said the label, on the same lines', () => {
    const plan = planRereading(
      [spokenBy('On Friday speaker_1 will send the signed report to Meridian.')],
      [reading('On Friday Voice 1 will send the signed report to Meridian.', SAID)],
      heard,
    );
    expect(plan.readings[0]).toEqual({ propose: false, same: 'report', correctionOf: null });
  });

  it('keeps a proposal that said the label when the reading now says "Voice 1"', () => {
    const plan = planRereading(
      [spokenBy('speaker_1 will send the signed report to Meridian on Friday.')],
      [reading('Voice 1 will send the signed report to Meridian on Friday.', SAID)],
      heard,
    );
    expect(plan.undecided).toEqual([{ id: 'report', fate: 'kept', by: 0, marked: false }]);
    expect(plan.readings[0]).toEqual({ propose: false, same: 'report', correctionOf: null });
  });
});
