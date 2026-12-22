import type { ContextIR } from '@robbie-brain/contracts';

/**
 * Format projections (spec §13.4).
 *
 * The ContextIR is the source; these are views of it. §14.3 puts a `context.md` in the
 * desktop bridge's `.brain/` directory, and §26 requires the system to be usable from Codex,
 * Claude Code, Gemini and OpenCode "mediante MCP o Markdown" — so Markdown is not a
 * convenience, it is the lowest-common-denominator interface that works with any agent that
 * can read a file.
 *
 * Two rules shape the output:
 *
 *   1. Uncertainty stays visible. A claim under review keeps its warning; a contradiction is
 *      shown as a contradiction, not silently resolved. §3.4 keeps that judgement with the
 *      human, and a renderer that tidied it away would quietly overrule that.
 *   2. Truncation is announced. A section dropped for budget is stated, so an agent knows the
 *      difference between "there are no open contradictions" and "you were not shown them".
 */

const bullet = (text: string) => `- ${text}`;

export function renderMarkdown(
  ir: ContextIR,
  truncatedSections: readonly string[] = [],
  omittedContested: Readonly<Record<string, number>> = {},
): string {
  const out: string[] = [];
  const truncated = new Set(truncatedSections);

  out.push(`# ${ir.current_state.title ?? 'Mission context'}`);
  out.push('');
  out.push(
    `> Revision ${ir.revision}` +
      (ir.current_state.state ? ` · state: **${ir.current_state.state}**` : ''),
  );
  out.push('');

  if (ir.objective) {
    out.push('## Objective', '', ir.objective, '');
  }
  if (ir.definition_of_done) {
    out.push('## Definition of done', '', ir.definition_of_done, '');
  }

  if (ir.constraints.length > 0) {
    out.push('## Constraints', '', ...ir.constraints.map(bullet), '');
  }

  // Contradictions come before claims deliberately: an agent that reads the beliefs first and
  // the conflicts afterwards has already begun reasoning from a premise that is in dispute.
  if (ir.contradictions.length > 0) {
    out.push('## Open contradictions', '');
    out.push(
      '_These claims cannot both hold. They are recorded, not resolved — deciding which',
      '_survives is a human judgement._',
      '',
    );
    for (const c of ir.contradictions) {
      out.push(`- **A:** ${c.claim_a.statement}`);
      out.push(`  **B:** ${c.claim_b.statement}`);
      if (c.note) out.push(`  _${c.note}_`);
    }
    out.push('');
  } else if (truncated.has('contradictions')) {
    out.push('## Open contradictions', '', '_Not included: token budget exceeded._', '');
  }

  if (ir.open_loops.length > 0) {
    out.push('## Open loops', '');
    for (const loop of ir.open_loops) {
      const blocked = loop.blocked_on ? ` _(waiting on ${loop.blocked_on})_` : '';
      out.push(bullet(`**${loop.loop_type}:** ${loop.question}${blocked}`));
    }
    out.push('');
  }

  // A flagged claim is still believed (ADR 0012) but it is not *settled*: a premise beneath it
  // moved and nobody has looked since. Filing it under "What is believed" beside verified
  // claims let an agent read it with the same confidence, indefinitely. It gets its own
  // heading, after the settled claims, saying what to do about it.
  const settled = ir.verified_claims.filter((c) => !c.needs_review_reason);
  const contested = ir.verified_claims.filter((c) => c.needs_review_reason);
  // The person's own words need no label; anything else says where it came from (ADR 0024).
  const evidence = (
    claim: ContextIR['verified_claims'][number],
    linkedNotes: readonly string[] = [],
  ) => {
    if (claim.citations.length === 0) return;
    const cite = (c: (typeof claim.citations)[number]) => {
      const labels = [
        ...(linkedNotes.includes(c.evidence_id) ? ['linked note'] : []),
        ...(c.source_type && !['user', 'device'].includes(c.source_type) ? [c.source_type] : []),
      ];
      return labels.length > 0 ? `${c.evidence_id} (${labels.join(', ')})` : c.evidence_id;
    };
    out.push(`  _evidence: ${claim.citations.map(cite).join(', ')}_`);
  };
  const renderClaim = (
    claim: ContextIR['verified_claims'][number],
    linkedNotes: readonly string[] = [],
  ) => {
    const confidence =
      claim.confidence === null ? '' : ` _(confidence ${claim.confidence.toFixed(2)})_`;
    out.push(bullet(`${claim.statement}${confidence}`));
    if (claim.needs_review_reason) out.push(`  > ⚠ Needs review — ${claim.needs_review_reason}`);
    evidence(claim, linkedNotes);
  };

  if (settled.length > 0) {
    out.push('## What is believed', '');
    settled.forEach((claim) => renderClaim(claim));
    out.push('');
  } else if (truncated.has('verified_claims')) {
    const n = omittedContested.verified_claims ?? 0;
    out.push(
      '## What is believed',
      '',
      `_Not included: token budget exceeded.${n > 0 ? ` ${n} contested claim(s) are among those omitted.` : ''}_`,
      '',
    );
  }

  if (contested.length > 0) {
    out.push('## Contested — a premise changed', '');
    out.push(
      '_Still the best current answer, but something it was derived from was corrected or ' +
        'retracted. Re-verify before acting on these; do not treat them as settled._',
      '',
    );
    contested.forEach((claim) => renderClaim(claim));
    out.push('');
  }

  const doubtNote =
    '_Accepted, but a premise beneath it was corrected or retracted. Recheck before following; ' +
    'do not treat it as settled._';
  const doubtful = (items: ContextIR['constraints_in_doubt']) => {
    for (const item of items ?? []) {
      out.push(bullet(item.statement));
      out.push(`  > ⚠ Needs review — ${item.needs_review_reason}`);
    }
  };
  if ((ir.constraints_in_doubt ?? []).length > 0) {
    out.push('## Constraints in doubt — recheck before following', '', doubtNote, '');
    doubtful(ir.constraints_in_doubt);
    out.push('');
  }
  if ((ir.procedures_in_doubt ?? []).length > 0) {
    out.push('## Procedures in doubt — recheck before following', '', doubtNote, '');
    doubtful(ir.procedures_in_doubt);
    out.push('');
  }

  if (ir.uncertain_claims.length > 0) {
    out.push('## Proposed, not yet accepted', '');
    out.push('_Proposals awaiting review. Do not treat these as settled._', '');
    for (const claim of ir.uncertain_claims) {
      out.push(bullet(claim.statement));
      if (claim.needs_review_reason) out.push(`  - _${claim.needs_review_reason}_`);
      // A proposal's evidence is what a reviewer weighs first, and text an agent captured is
      // the shape a poisoning chain leaves.
      evidence(claim);
    }
    out.push('');
  }

  // After everything the mission itself holds. These were accepted as true, not as part of this
  // mission: what ties them to it is that a person linked the note they come from.
  const linked = ir.linked_note_claims ?? [];
  if (linked.length > 0 || truncated.has('linked_note_claims')) {
    out.push('## From notes linked to this mission', '');
    if (linked.length > 0) {
      out.push(
        '_Accepted claims of notes a person linked here. They were not stated for this mission._',
        '',
      );
      for (const doubtful of [false, true]) {
        const group = linked.filter((c) => Boolean(c.needs_review_reason) === doubtful);
        if (group.length === 0) continue;
        if (doubtful) out.push('### Contested — a premise changed', '', doubtNote, '');
        group.forEach((claim) => renderClaim(claim, claim.from_linked_notes));
        out.push('');
      }
    }
    if (truncated.has('linked_note_claims')) {
      out.push(
        linked.length > 0
          ? '_There are more: they did not fit the token budget._'
          : '_Not included: token budget exceeded._',
        '',
      );
    }
  }

  if (ir.decisions.length > 0) {
    out.push('## Decisions', '');
    for (const decision of ir.decisions) {
      out.push(`### ${decision.title}`);
      out.push('');
      out.push(decision.statement);
      if (decision.rationale) out.push('', `_Why:_ ${decision.rationale}`);
      if (decision.rejected_options.length > 0) {
        // The rejected options are the part that stops the same debate being reopened.
        out.push('', '_Rejected:_');
        for (const option of decision.rejected_options) {
          out.push(
            bullet(
              `${option.label}${option.rejected_because ? ` — ${option.rejected_because}` : ''}`,
            ),
          );
        }
      }
      out.push('');
    }
  }

  if (ir.relevant_procedures.length > 0) {
    out.push('## Procedures', '', ...ir.relevant_procedures.map((p) => bullet(p.statement)), '');
  }

  if (ir.artifacts.length > 0) {
    out.push('## Artifacts', '');
    for (const artifact of ir.artifacts) {
      out.push(
        bullet(
          `**${artifact.name}** (${artifact.artifact_type})${artifact.uri ? ` — ${artifact.uri}` : ''}`,
        ),
      );
    }
    out.push('');
  }

  if (ir.questions.length > 0) {
    out.push('## Open questions', '', ...ir.questions.map(bullet), '');
  }

  out.push('## What you may do', '');
  out.push(...ir.allowed_actions.map((a) => bullet(`\`${a}\``)));
  out.push('');
  out.push('## What you may not do', '');
  // Stated explicitly rather than left as "anything not listed above": an agent reasons about
  // what it was told, and an absent capability is invisible where a stated prohibition is not.
  out.push(...ir.forbidden_actions.map((a) => bullet(`\`${a}\``)));
  out.push('');

  if (truncatedSections.length > 0) {
    out.push('---', '');
    out.push(
      `_Sections omitted to fit the token budget: ${truncatedSections.join(', ')}. ` +
        `Request a larger budget or fewer sections to see them._`,
    );
    const lost = Object.entries(omittedContested);
    out.push(
      '',
      lost.length > 0
        ? `_Contested (review-flagged) items omitted: ${lost.map(([k, n]) => `${k} ${n}`).join(', ')}. Do not assume nothing is in doubt._`
        : '_No contested (review-flagged) items were among the omitted sections._',
    );
    out.push('');
  }

  out.push('---', '');
  out.push(
    `_Compiled from ${ir.source_manifest.length} objects at revision ${ir.revision}. ` +
      `Pass this revision back as \`known_revision\` to be told which sections changed._`,
  );

  return out.join('\n');
}

/** The mobile summary (§13.4) — what fits on a phone while resuming a mission. */
export function renderMobile(ir: ContextIR): string {
  const out: string[] = [];
  out.push(ir.current_state.title ?? 'Mission');
  if (ir.objective) out.push('', ir.objective);

  if (ir.open_loops.length > 0) {
    out.push('', `Open (${ir.open_loops.length}):`);
    // Three, not all: this view exists to be glanceable. The full set is one request away.
    for (const loop of ir.open_loops.slice(0, 3)) out.push(`• ${loop.question}`);
  }
  if (ir.contradictions.length > 0) {
    out.push('', `⚠ ${ir.contradictions.length} unresolved contradiction(s)`);
  }
  const needsReview = [...ir.verified_claims, ...(ir.linked_note_claims ?? [])].filter(
    (c) => c.needs_review_reason,
  ).length;
  if (needsReview > 0) out.push(`⚠ ${needsReview} claim(s) need review`);

  return out.join('\n');
}
