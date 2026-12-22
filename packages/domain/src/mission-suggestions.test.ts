import { describe, expect, it } from 'vitest';
import {
  FEW_NOTES,
  MAX_SUGGESTIONS_PER_NOTE,
  nearlyIdenticalNames,
  stem,
  suggester,
  type SuggestionMission,
  type SuggestionSpace,
} from './mission-suggestions.js';

/**
 * The first group is real use with the names changed: a mission about building a fixed-wing
 * drone, one accepted sentence about it, and the notes of the days around it. Transcription
 * wrote the name in two ways and most notes never say it.
 */

const HALCYON = { id: 'halcyon', name: 'Halcyon', kind: 'project', names: [] };
const PEOPLE = ['Lucia', 'Mariana'].map((name) => ({
  id: name.toLowerCase(),
  name,
  kind: 'person',
  names: [],
}));
const ABOUT_HALCYON = {
  id: 'about',
  statement:
    'Todo lo relacionado a impresión 3D, trabajo con icopor o EPP, tubos de fibra de carbono es de mi proyecto Halcyon',
  entityIds: ['halcyon'],
};

const SUGGESTED = {
  misspelt: 'Para Halcion las partes grandes de las alas ya se están imprimiendo',
  glue: 'falta comprar el pegante para unir las alas y las partes de EPP del drone',
  rods: 'se necesitan 3 varillas de 3 milímetros de fibra de carbono para armar el drone',
  base: 'apenas termine la siguiente impresión del drone hay que imprimir la base del ala derecha',
};
const UNRELATED = {
  launch: 'hoy hay un lanzamiento de Meridian a las 6 de la tarde',
  meeting: 'tenemos una reunión en la tarde con Lucia para revisar el diseño del front',
  payment: 'hoy hay que enviar el pago de Mariana cuando ella envíe la cuenta de cobro',
};

const spanish = {
  title: 'Construir el drone Halcyon',
  objective: 'Construir y volar un drone de ala fija llamado Halcyon',
};
const english = {
  title: 'Build the Halcyon drone',
  objective: 'Build and fly a fixed-wing drone called Halcyon',
};

const mission = (over: Partial<SuggestionMission> = {}): SuggestionMission => ({
  id: 'mission',
  ...spanish,
  entityIds: [],
  linkedNotes: [],
  ...over,
});

const sampleOf = (texts: readonly string[]) =>
  texts.map((text, i) => ({ id: `note-${i}`, text, claims: [] }));

const run = (space: Partial<SuggestionSpace>, text: string, id = 'the-note') =>
  suggester({ missions: [mission()], entities: [], acceptedClaims: [], sample: [], ...space })({
    id,
    text,
    claims: [],
  });

/** Unremarkable notes, each with words of its own, to make a space of any size. */
const filler = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `filler-${i}`,
    text: `La receta número ${i} lleva tomate y albahaca, dijo la vecina`,
  }));

describe('the notes of real use', () => {
  const notes = sampleOf([...Object.values(SUGGESTED), ...Object.values(UNRELATED)]);
  const base = { entities: [HALCYON, ...PEOPLE], acceptedClaims: [ABOUT_HALCYON] };

  describe.each([
    ['a mission in Spanish', mission()],
    ['a mission in English', mission(english)],
    ['a mission tied to the project', mission({ entityIds: ['halcyon'] })],
  ])('%s', (_name, m) => {
    // Seven notes, about ten, and enough of them for frequency to mean something.
    it.each([0, 3, 60, 400])('with %i other notes in the space', (others) => {
      const suggest = suggester({
        ...base,
        missions: [m],
        sample: [...notes, ...filler(others)],
      });
      const kinds = notes.map((note) => suggest(note)[0]?.reason.kind ?? null);
      expect(kinds).toEqual(['name', 'topic', 'topic', 'topic', null, null, null]);
    });
  });

  it('says why in words the person can find', () => {
    const suggest = suggester({ ...base, missions: [mission()], sample: notes });
    expect(suggest(notes[0]!)[0]!.reason).toEqual({
      kind: 'name',
      terms: ['Halcion'],
      entity: { id: 'halcyon', name: 'Halcyon' },
      claim: null,
    });
    const rods = suggest(notes[2]!)[0]!.reason;
    expect(rods.claim).toEqual({ id: 'about', statement: ABOUT_HALCYON.statement });
    expect(rods.entity).toEqual({ id: 'halcyon', name: 'Halcyon' });
    expect(rods.terms).toEqual(['fibra', 'carbono', 'drone']);
  });

  it('needs neither the accepted sentence nor a known entity to recognise the name', () => {
    const suggest = suggester({
      missions: [mission()],
      entities: [],
      acceptedClaims: [],
      sample: notes,
    });
    expect(suggest(notes[0]!)[0]?.reason.kind).toBe('name');
    expect(notes.slice(4).map((note) => suggest(note))).toEqual([[], [], []]);
  });

  it('still finds nothing to say about the unrelated notes once the project has linked ones', () => {
    const linked = notes.slice(0, 4).map(({ id, text }) => ({ id, text }));
    const suggest = suggester({
      ...base,
      missions: [mission({ linkedNotes: linked })],
      sample: notes,
    });
    expect(notes.slice(4).map((note) => suggest(note))).toEqual([[], [], []]);
  });
});

describe('few notes', () => {
  it('asks for two distinctive words where counting means nothing', () => {
    const acceptedClaims = [ABOUT_HALCYON];
    const entities = [HALCYON];
    const text = 'El icopor llegó roto';
    expect(run({ acceptedClaims, entities, sample: filler(FEW_NOTES - 1) }, text)).toEqual([]);
    expect(
      run({ acceptedClaims, entities, sample: filler(FEW_NOTES) }, text)[0]?.reason,
    ).toMatchObject({ kind: 'topic', terms: ['icopor'] });
  });

  it('does not take a common word for a distinctive one because it was said once', () => {
    const missions = [
      mission({ title: 'Pagos', objective: 'Hacer los pagos de la semana a tiempo' }),
    ];
    for (const text of Object.values(UNRELATED)) {
      expect(run({ missions, sample: sampleOf([text]) }, text)).toEqual([]);
    }
  });
});

describe('a space with many notes', () => {
  it('stops counting a word everybody uses', () => {
    const sample = Array.from({ length: 200 }, (_, i) => ({
      id: `n${i}`,
      text: `El drone y las alas, vuelo ${i}`,
    }));
    expect(run({ sample }, 'Otro drone con otras alas')).toEqual([]);
  });

  it('keeps counting the vocabulary of a project that has many linked notes', () => {
    const about = Array.from({ length: 60 }, (_, i) => ({
      id: `n${i}`,
      text: `El larguero y la costilla, prueba ${i}`,
    }));
    const sample = [...about, ...filler(140)];
    const text = 'Lijar el larguero y pegar la costilla';
    expect(run({ sample }, text)).toEqual([]);
    const missions = [mission({ linkedNotes: about })];
    expect(run({ missions, sample }, text)[0]?.reason).toMatchObject({
      kind: 'wording',
      terms: ['larguero', 'costilla'],
    });
  });
});

describe('names', () => {
  const entities = [HALCYON];
  const says = (text: string, over: Partial<SuggestionSpace> = {}) =>
    run({ entities, ...over }, text)[0]?.reason.kind === 'name';

  it.each(['Halcyon', 'halcyon', 'Halcion', 'HALCYON', 'Hálcyon', 'Alcion', 'Halycon'])(
    'recognises %s',
    (name) => expect(says(`Ayer hablamos de ${name} otra vez`)).toBe(true),
  );

  it.each(['Falcon', 'Balcón', 'halcones', 'Halberd'])('does not take %s for it', (name) =>
    expect(says(`Ayer hablamos de ${name} otra vez`)).toBe(false),
  );

  it('recognises the misspelling when extraction has made an entity of it', () => {
    const slip = { ...HALCYON, id: 'halcion', name: 'Halcion' };
    expect(says('Ayer hablamos de Halcion otra vez', { entities: [HALCYON, slip] })).toBe(true);
  });

  it('uses the other names a person gave the project', () => {
    const renamed = [{ ...HALCYON, names: ['Pájaro Azul'] }];
    expect(says('El pajaro azul ya vuela', { entities: renamed })).toBe(true);
    expect(says('El cielo azul de Porto', { entities: renamed })).toBe(false);
  });

  it('does not match a short name loosely, or as an ordinary word', () => {
    const sol = [{ id: 'sol', name: 'Sol', kind: 'project', names: [] }];
    const missions = [mission({ title: 'Terminar Sol', objective: 'Terminarlo', entityIds: [] })];
    expect(says('Hoy avanzamos en Sol', { entities: sol, missions })).toBe(true);
    expect(says('Hoy salió el sol', { entities: sol, missions })).toBe(false);
    expect(says('Hoy avanzamos en Son', { entities: sol, missions })).toBe(false);
  });

  it('does not take one person for another with a similar name', () => {
    const missions = [mission({ title: 'Fiesta', objective: 'Sorpresa', entityIds: ['mariana'] })];
    const marina = { id: 'marina', name: 'Marina', kind: 'person', names: [] };
    const both = { entities: [...PEOPLE, marina], missions };
    expect(says('Llamar a Mariana', both)).toBe(true);
    expect(says('Llamar a Marina', both)).toBe(false);
  });

  it('does not take a person the objective mentions for the name of the mission', () => {
    const missions = [mission({ title: 'Arreglar el front', objective: 'Hacerlo con Lucia' })];
    expect(run({ missions, entities: PEOPLE }, 'Almuerzo con Lucia')).toEqual([]);
  });
});

describe('entities', () => {
  it('prefers a claim that names what the person tied to the mission', () => {
    const claim = { id: 'c1', statement: 'Halcyon vuela en Porto', entityIds: ['halcyon'] };
    const suggest = suggester({
      missions: [mission({ entityIds: ['halcyon'] })],
      entities: [HALCYON],
      acceptedClaims: [],
      sample: [],
    });
    expect(suggest({ id: 'n', text: 'Halcyon vuela en Porto', claims: [claim] })).toEqual([
      {
        missionId: 'mission',
        reason: {
          kind: 'entity',
          terms: ['Halcyon'],
          entity: { id: 'halcyon', name: 'Halcyon' },
          claim: { id: 'c1', statement: 'Halcyon vuela en Porto' },
        },
      },
    ]);
  });
});

it('ranks by reason and stops at three missions', () => {
  const missions = [
    mission({ id: 'wording', title: 'Taller', objective: 'Lijar largueros y costillas' }),
    mission({ id: 'name' }),
    ...['a', 'b', 'c'].map((id) => mission({ id, entityIds: ['halcyon'] })),
  ];
  const claim = { id: 'c1', statement: 'Halcyon', entityIds: ['halcyon'] };
  const found = suggester({ missions, entities: [HALCYON], acceptedClaims: [], sample: [] })({
    id: 'n',
    text: 'Halcyon: lijar el larguero y la costilla',
    claims: [claim],
  });
  expect(MAX_SUGGESTIONS_PER_NOTE).toBe(3);
  expect(found.map((s) => s.missionId)).toEqual(['a', 'b', 'c']);
  const fewer = suggester({
    missions: missions.slice(0, 3),
    entities: [HALCYON],
    acceptedClaims: [],
    sample: [],
  })({ id: 'n', text: 'Halcyon: lijar el larguero y la costilla', claims: [claim] });
  expect(fewer.map((s) => s.missionId)).toEqual(['a', 'name', 'wording']);
});

it.each([
  ['alas', 'ala'],
  ['impresiones', 'impresión'],
  ['drones', 'dron'],
  ['drone', 'dron'],
  ['partes', 'parte'],
  ['motores', 'motor'],
  ['wires', 'wire'],
  ['batteries', 'battery'],
])('gives %s and %s one form', (a, b) => expect(stem(a)).toBe(stem(b)));

describe('nearly identical names', () => {
  const alike = (a: string, b: string) =>
    nearlyIdenticalNames([{ names: [a] }, { names: [b] }]).length === 1;

  it.each([
    ['Halcyon', 'Halcion'],
    ['Proyecto Halcyon', 'halcyon'],
    ['Ala Norte Halcyon', 'Ala Norte Halcion'],
  ])('points out %s and %s', (a, b) => expect(alike(a, b)).toBe(true));

  it.each([
    ['Ana', 'Ada'],
    ['Fase 1', 'Fase 2'],
    ['Halcyon 1', 'Halcyon 2'],
    ['Porto', 'Meridian'],
    ['Lucia', 'Lucia Mendes'],
    ['The project', 'El proyecto'],
  ])('leaves %s and %s alone', (a, b) => expect(alike(a, b)).toBe(false));
});
