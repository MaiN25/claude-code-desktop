'use strict';
/**
 * Readers for what Claude Code and MCP servers hand a chat outside its
 * message stream: control-call replies (account, plan usage, connector
 * status, sign-in), MCP elicitation requests and the answers to them, and the
 * plan behind an ExitPlanMode call.
 *
 * All of it is untrusted and some of it holds secrets (tokens in connector
 * configs and sign-in URLs), so each reader keeps only what the renderer may
 * show, cut to size. Pure apart from planTextOf's file read, so tests feed
 * them recorded replies.
 */

const fs = require('node:fs');
const path = require('node:path');

const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const textOr = (value, max = 200) => clip(value, max) || null;

/**
 * Who a chat is signed in as, for the info panel: the account's own email,
 * organization and plan, and the API backend. Token and key sources stay here.
 */
function accountOf(info) {
  if (!info || typeof info !== 'object') return null;
  return {
    email: textOr(info.email),
    organization: textOr(info.organization),
    plan: textOr(info.subscriptionType, 60),
    provider: textOr(info.apiProvider, 40),
  };
}

/** The plan usage windows in a `/usage` answer, in the order the panel lists them. */
const PLAN_WINDOWS = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_oauth_apps'];

/**
 * A `/usage` answer cut to what the panel shows: each plan window's use
 * (0-100) and reset time (ISO), or `available: false` off a subscription.
 * Session cost and the transcript scan are left out.
 */
function planUsageOf(response) {
  if (!response || typeof response !== 'object') return null;
  const limits = response.rate_limits && typeof response.rate_limits === 'object' ? response.rate_limits : null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const windowOf = (type, w, name = null) => ({
    type,
    name,
    utilization: num(w.utilization_precise) ?? num(w.utilization),
    resetsAt: textOr(w.resets_at, 40),
  });
  const windows = [];
  if (limits) {
    for (const type of PLAN_WINDOWS) {
      const w = limits[type];
      if (w && typeof w === 'object' && num(w.utilization) != null) windows.push(windowOf(type, w));
    }
    for (const w of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
      const name = textOr(w?.display_name, 60);
      if (name && num(w.utilization) != null) windows.push(windowOf(`model:${name}`, w, name));
    }
  }
  return {
    available: Boolean(response.rate_limits_available && limits),
    plan: textOr(response.subscription_type, 60),
    windows,
  };
}

/** A URL without its credentials, query or fragment, where tokens tend to sit. */
function bareUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '';
  }
}

/** What the connector popup may show of a server's status: nothing that can hold a secret. */
function connectorOf(s) {
  const config = s.config || {};
  const type = config.type || (config.command ? 'stdio' : config.url ? 'http' : null);
  return {
    name: s.name,
    status: s.status,
    error: typeof s.error === 'string' ? s.error.slice(0, 2000) : null,
    source: s.source ?? null,
    scope: s.scope ?? null,
    version: s.serverInfo?.version || null,
    serverName: s.serverInfo?.name || null,
    toolCount: Array.isArray(s.tools) ? s.tools.length : null,
    type,
    address: config.url ? bareUrl(config.url) : config.command ? path.basename(String(config.command)) : null,
  };
}

/** A model from supportedModels, as the picker lists it. */
function modelOf(m) {
  return {
    value: m.value,
    label: m.displayName || m.value,
    resolved: m.resolvedModel || '',
    description: m.description || '',
    efforts: m.supportsEffort ? m.supportedEffortLevels || [] : [],
  };
}

/** A link the app may open for a connector's sign-in: http(s) only, else null. */
function webUrlOf(url) {
  if (typeof url !== 'string' || url.length > 8000) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null;
  } catch {
    return null;
  }
}

/**
 * What the app does with an mcp_authenticate reply: { ok, url } to open in
 * the browser (url null when no sign-in is needed), or { ok: false, error }.
 * The reply's state and port stay here. A callback the CLI does not catch on
 * localhost would need the app to relay it, which it does not do.
 */
function mcpAuthOf(reply) {
  if (!reply || typeof reply !== 'object') return { ok: false, error: 'The sign-in did not start.' };
  if (reply.requiresUserAction === false) return { ok: true, url: null };
  if (reply.callbackExpected && reply.redirectScheme && reply.redirectScheme !== 'localhost') {
    return { ok: false, error: 'This connector signs in through a callback the app cannot receive.' };
  }
  const url = webUrlOf(reply.authUrl);
  return url ? { ok: true, url } : { ok: false, error: 'The connector sent no web sign-in page.' };
}

/**
 * The fields an MCP form elicitation asks for, from its JSON schema: top-level
 * text, number, integer, yes/no and string-choice fields. Null when the schema
 * asks for anything else (arrays, objects), which the card cannot draw.
 */
function elicitationFieldsOf(schema) {
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object' ? schema.properties : null;
  if (!props) return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((r) => typeof r === 'string') : []);
  const fields = [];
  for (const name of Object.keys(props).slice(0, 50)) {
    const p = props[name];
    if (!p || typeof p !== 'object') return null;
    const field = { name: name.slice(0, 200), title: clip(p.title, 200) || name.slice(0, 200), description: clip(p.description, 1000), required: required.has(name) };
    const choices = Array.isArray(p.enum)
      ? p.enum.map((v, i) => ({ value: v, label: Array.isArray(p.enumNames) ? p.enumNames[i] : v }))
      : Array.isArray(p.oneOf) ? p.oneOf.map((o) => ({ value: o?.const, label: o?.title ?? o?.const })) : null;
    if (choices) {
      if (p.type && p.type !== 'string') return null;
      field.type = 'enum';
      field.options = choices.filter((c) => typeof c.value === 'string').slice(0, 100)
        .map((c) => ({ value: c.value.slice(0, 500), label: clip(typeof c.label === 'string' ? c.label : c.value, 200) }));
    } else if (['string', 'number', 'integer', 'boolean'].includes(p.type)) {
      field.type = p.type;
    } else {
      return null;
    }
    if (['string', 'number', 'boolean'].includes(typeof p.default)) field.default = typeof p.default === 'string' ? p.default.slice(0, 2000) : p.default;
    fields.push(field);
  }
  return fields;
}

/**
 * What the elicitation card shows. The server's words are untrusted text;
 * a URL that is not http(s) is dropped, so the card cannot open it.
 */
function elicitationOf(request = {}) {
  const mode = request.mode === 'url' ? 'url' : 'form';
  return {
    server: clip(request.serverName, 200),
    mode,
    message: clip(request.message, 4000),
    title: clip(request.title, 200) || null,
    url: mode === 'url' ? webUrlOf(request.url) : null,
    fields: mode === 'form' ? elicitationFieldsOf(request.requestedSchema) : null,
  };
}

/**
 * A form answer checked against the fields that were asked: each value of the
 * right type, choices among the options, required ones present, nothing else.
 * Returns { content } or { error }.
 */
function elicitationContentOf(fields, content) {
  if (!Array.isArray(fields)) return { error: 'This form cannot be answered here.' };
  const given = content && typeof content === 'object' ? content : {};
  const out = {};
  for (const f of fields) {
    let v = Object.hasOwn(given, f.name) ? given[f.name] : undefined;
    if (v === '' || v === null) v = undefined;
    if (v === undefined) {
      if (f.required) return { error: `${f.title} is required.` };
      continue;
    }
    if (f.type === 'boolean') {
      if (typeof v !== 'boolean') return { error: `${f.title} must be yes or no.` };
    } else if (f.type === 'number' || f.type === 'integer') {
      v = typeof v === 'string' ? Number(v.trim()) : v;
      if (typeof v !== 'number' || !Number.isFinite(v) || (f.type === 'integer' && !Number.isInteger(v))) {
        return { error: `${f.title} must be ${f.type === 'integer' ? 'a whole number' : 'a number'}.` };
      }
    } else if (f.type === 'enum') {
      if (!f.options.some((o) => o.value === v)) return { error: `${f.title}: pick one of the choices.` };
    } else {
      if (typeof v !== 'string') return { error: `${f.title} must be text.` };
      v = v.slice(0, 10_000);
    }
    out[f.name] = v;
  }
  return { content: out };
}

/**
 * The plan behind an ExitPlanMode call. The CLI has sent it inline as `plan`
 * and, in newer versions, as a path to a plan file, so both are tried. A
 * missing or unreadable file yields '' and the card falls back to the input.
 */
function planTextOf(input) {
  if (!input || typeof input !== 'object') return '';
  if (typeof input.plan === 'string' && input.plan.trim()) return input.plan;
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string' || !/plan/i.test(key) || !/\.md$/i.test(value)) continue;
    try {
      return fs.readFileSync(value, 'utf8').slice(0, 200_000);
    } catch {
      /* try the next field */
    }
  }
  return '';
}

module.exports = {
  accountOf,
  planUsageOf,
  connectorOf,
  modelOf,
  mcpAuthOf,
  elicitationOf,
  elicitationContentOf,
  planTextOf,
};
