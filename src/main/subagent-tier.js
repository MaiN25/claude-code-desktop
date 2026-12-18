'use strict';
/**
 * Which model a subagent needs, from what it is asked to do. Finding,
 * listing and summarising run well on Haiku; anything that needs judgement
 * (design, debugging, review, writing code) gets Sonnet. Never more than the
 * chat's own tier, and never over a model the call already names.
 */

const { modelFor } = require('./profiles');
const { getProvider } = require('./profiles-store');

const RANK = { haiku: 0, sonnet: 1, opus: 2 };
/** The tier a model name belongs to; an unknown or unset one counts as the most expensive. */
const tierOf = (model) => (/haiku/i.test(model || '') ? 'haiku' : /sonnet/i.test(model || '') ? 'sonnet' : 'opus');

/**
 * The model subagents get when their definition names none. A cheaper tier
 * than the chat's own is used; a chat already on that tier or below keeps
 * its own model, so a Haiku chat never pays for Sonnet subagents.
 */
function subagentModelFor(profileId, chatModel, wanted) {
  // 'auto' picks per task in the PreToolUse hook; Sonnet is the default under it.
  if (wanted === 'auto') wanted = 'sonnet';
  if (!wanted || wanted === 'inherit' || !(wanted in RANK)) return null;
  if (RANK[wanted] >= RANK[tierOf(chatModel)]) return null;
  const name = modelFor(profileId, wanted);
  // A gateway names its own models; with none set for this tier, the bare
  // alias may not exist there, so subagents keep the chat's model.
  if (name === wanted && getProvider(profileId)?.type === 'gateway') return null;
  return name;
}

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

module.exports = { pickTier, subagentModelFor, tierOf };
