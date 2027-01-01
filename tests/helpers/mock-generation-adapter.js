/**
 * Deterministic Mock Generation Adapter — FOR AUTOMATED TESTS ONLY.
 * Must NEVER be imported by production server code.
 */
export class MockGenerationAdapter {
  constructor(handler) {
    this.handler = handler || ((req) => ({
      requestId: req.requestId,
      status: 'ok',
      output: {
        startingPosition: `At the outer watch post with ${req.character.displayName}.`,
        narrativeRelationship: `Recently arrived observer familiar with ${req.canonContext.packId}.`,
        initialSituation: 'An unscheduled bell rings at dusk while the crew finishes evening rounds.',
        relevantKnowledge: {
          knows: (req.character.knowledge?.knows || []).map((k) => k.statement),
          doesNotKnow: (req.character.knowledge?.doesNotKnow || []).map((k) => k.statement)
        },
        immediateContext: 'Light fog drifts across the stone steps as the door stands slightly ajar.',
        proposedNewEntities: [],
        claims: [
          {
            text: 'Arrived on the evening transport.',
            citedProvenanceIds: req.provenanceReferences.slice(0, 1),
            epistemicStatus: 'inferred'
          }
        ]
      },
      meta: { generatorKind: 'mock', generatedAt: new Date().toISOString() }
    }));
  }

  isConfigured() {
    return true;
  }

  async generate(request) {
    if (request.signal?.aborted) {
      const err = new Error('Generation cancelled.');
      err.code = 'CANCELLED';
      err.statusCode = 499;
      throw err;
    }
    return this.handler(request);
  }
}
