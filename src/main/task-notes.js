'use strict';
/**
 * A background subagent's completion, as Claude Code adds it to the chat: a
 * user-role message holding <task-notification> with the call's tool id, a
 * status, a one-line summary and the full report in <result>. The app hid it
 * as plumbing, so the findings were nowhere to be seen.
 */

const tag = (text, name) => {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text);
  return m ? m[1].trim() : '';
};

/** { toolId, taskId, status, summary, result } from a notification's text, or null. */
function parseTaskNotification(text) {
  if (typeof text !== 'string' || !text.includes('<task-notification>')) return null;
  const body = tag(text, 'task-notification');
  if (!body) return null;
  return {
    toolId: tag(body, 'tool-use-id') || null,
    taskId: tag(body, 'task-id') || null,
    status: tag(body, 'status') || 'completed',
    summary: tag(body, 'summary'),
    result: tag(body, 'result'),
  };
}

module.exports = { parseTaskNotification };
