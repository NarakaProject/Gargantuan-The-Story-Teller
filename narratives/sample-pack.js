/**
 * Small, original, generic sample Narrative Pack seeded ONCE on first run.
 * Contains zero references to Nyhilimph or any external universe.
 * Editable and deletable — never recreated once deleted by the user.
 */
export const SAMPLE_NARRATIVE_PACK = {
  schemaVersion: '1.1.0',
  id: 'the-lantern-quay',
  metadata: {
    title: 'The Lantern Quay',
    description: 'A quiet coastal mystery set in a fog-bound harbor town where old lighthouse ledgers hide forgotten voyages.',
    version: '1.0.0',
    author: 'Gargantuan Sample',
    language: 'en',
    tags: ['mystery', 'coastal', 'sample']
  },
  world: {
    overview: 'Alderhaven is a modest tidal port built along three crescent piers. Most trade arrives by coastal ferry, and evenings are marked by the harbor bell and brass lanterns along the quay.',
    setting: 'Low-fantasy maritime town with early-industrial clockwork beacons, rain-slick cobblestones, and narrow boarding houses overlooking the bay.',
    history: [
      'The port grew around the old salt-curing warehouses two centuries ago.',
      'Ten years ago, the outer breakwater lantern went dark for a single night during a calm tide; the ledger page for that date was later torn out.'
    ],
    timeline: [
      { period: '200 years ago', event: 'First stone quay and salt storehouses constructed at Alderhaven.' },
      { period: '10 years ago', event: 'The Silent Tide: outer lantern extinguished for one unrecorded night.' }
    ],
    rules: [
      'No overt spellcasting or high-tech devices exist in Alderhaven.',
      'The harbor gates lock from midnight until first light unless cleared by the quaymaster.'
    ],
    facts: [
      'The harbor archive keeps duplicate weather slips in locked tin boxes.',
      'Salt-fog rolls in almost every evening between dusk and midnight.'
    ]
  },
  locations: [
    {
      id: 'lantern-pier',
      name: 'Lantern Pier',
      description: 'The oldest wooden jetty, lined with hooded oil lamps and mooring rings worn smooth by iron chain.',
      tags: ['harbor', 'outdoor']
    },
    {
      id: 'quaymasters-office',
      name: 'Quaymaster’s Office',
      description: 'A cramped stone room smelling of cedar, damp paper, and lamp oil. Shelves hold decades of arrival logs.',
      tags: ['archive', 'indoor']
    }
  ],
  entities: [
    {
      id: 'harbor-bell',
      name: 'The Harbor Bell',
      type: 'landmark',
      description: 'A bronze bell struck on the hour and whenever a vessel enters the narrows in dense fog.',
      tags: ['signal']
    }
  ],
  characters: [
    {
      id: 'marta-brennan',
      name: 'Marta Brennan',
      role: 'Quaymaster',
      personality: 'Dry-humored, observant, protective of routine, slow to trust unannounced visitors.',
      background: 'Has kept the arrival books for twenty-two years after inheriting the post from her uncle.',
      relationships: [
        { target: 'Thomas Hale', summary: 'Polite friction; dislikes his late-night repair requests.' }
      ],
      knowledge: {
        knows: ['The duplicate weather slips exist inside the cellar archive.'],
        doesNotKnow: ['Who removed the ledger page from the Silent Tide.']
      }
    },
    {
      id: 'thomas-hale',
      name: 'Thomas Hale',
      role: 'Lantern Keeper',
      personality: 'Quiet, meticulous, slightly superstitious about sea fog.',
      background: 'Maintains the breakwater beacon lenses and brass regulators.',
      relationships: [
        { target: 'Marta Brennan', summary: 'Respects her honesty even when they disagree.' }
      ],
      knowledge: {
        knows: ['A spare brass lens was checked out ten years ago and never returned.'],
        doesNotKnow: ['What vessel anchored beyond the breakwater that night.']
      }
    }
  ],
  style: {
    tone: 'Quiet, atmospheric, grounded',
    genre: ['mystery', 'maritime'],
    themes: ['memory', 'omission', 'routine'],
    guidance: [
      'Favor concrete sensory details over melodrama.',
      'Allow quiet conversations and gradual discovery.'
    ]
  },
  opening: {
    scenario: 'A late-autumn ferry docks just before dusk, carrying a sealed canvas satchel addressed to no one listed on the quay registry.',
    startingContext: 'Fog is settling across Lantern Pier while Marta Brennan prepares to close the evening logbook.'
  },
  customSections: [],
  documents: []
};
