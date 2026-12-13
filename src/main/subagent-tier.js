'use strict';
/**
 * Which model a subagent needs, from what it is asked to do. Finding,
 * listing and summarising run well on Haiku; anything that needs judgement
 * (design, debugging, review, writing code) gets Sonnet. Never more than the
 * chat's own tier, and never over a model the call already names.
 */

const RANK = { haiku: 0, sonnet: 1, opus: 2 };
const tierOf = (model) => (/haiku/i.test(model || '') ? 'haiku' : /sonnet/i.test(model || '') ? 'sonnet' : 'opus');

const JUDGEMENT = /\b(architect\w*|design\w*|refactor\w*|implement\w*|debug\w*|root cause|security|review\w*|audit\w*|plan(?:s|ning)?|migrat\w*|optimi[sz]\w*|why (?:does|is|do)|fix\w*|write (?:the|a|new|tests?)|complex)\b/i;
const LOOKUP = /\b(find\w*|search\w*|locate\w*|list\w*|look(?:ing)? up|grep|where (?:is|are)|which (?:files?|functions?|modules?)|count\w*|collect\w*|gather\w*|fetch\w*|summari[sz]\w*|check (?:whether|if)|exists?)\b/i;

/**
 * @param {object} input  the Agent tool's input
 * @param {string} [chatModel]
 * @returns {{ tier: 'haiku'|'sonnet', why: string } | null}  null leaves the call as it is
 */
function pickTier(input, chatModel) {
  if (!input || typeof input !== 'object' || input.model || input.subagent_type === 'fork') return null;
  const text = `${input.description || ''}\n${String(input.prompt || '').slice(0, 2000)}`;
  let tier;
  let why;
  if (/^explore$/i.test(input.subagent_type || '')) {
    tier = 'haiku';
    why = 'a read-only search';
  } else if (LOOKUP.test(text) && !JUDGEMENT.test(text)) {
    tier = 'haiku';
    why = 'a lookup';
  } else {
    tier = 'sonnet';
    why = 'it needs judgement';
  }
  return RANK[tier] < RANK[tierOf(chatModel)] ? { tier, why } : null;
}

module.exports = { pickTier };
