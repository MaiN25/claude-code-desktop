'use strict';
/**
 * Which model subagents get. A model the call itself names always wins and is
 * never touched. Otherwise the setting decides: 'inherit' (the default) leaves
 * them on the chat's model, a fixed tier applies to every subagent that names
 * none, whatever the chat runs on.
 */

const { modelFor } = require('./profiles');
const { readPref } = require('./prefs');
const { getProvider } = require('./profiles-store');

/** A saved value: a fixed tier, or 'inherit' for anything else ('auto' from older versions too). */
const normalizeSubagentModel = (v) => readPref('subagentModel', { subagentModel: v });

/**
 * The model for CLAUDE_CODE_SUBAGENT_MODEL, or null to leave subagents on the
 * chat's model.
 */
function subagentModelFor(profileId, wanted) {
  const tier = normalizeSubagentModel(wanted);
  if (tier === 'inherit') return null;
  const name = modelFor(profileId, tier);
  // A gateway names its own models; with none set for this tier, the bare
  // alias may not exist there, so subagents keep the chat's model.
  if (name === tier && getProvider(profileId)?.type === 'gateway') return null;
  return name;
}

module.exports = { subagentModelFor, normalizeSubagentModel };
