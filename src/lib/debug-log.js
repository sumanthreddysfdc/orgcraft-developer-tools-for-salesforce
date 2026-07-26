const IMPORTANT_TYPES = new Set([
  "EXECUTION_STARTED", "EXECUTION_FINISHED", "CODE_UNIT_STARTED", "CODE_UNIT_FINISHED",
  "METHOD_ENTRY", "METHOD_EXIT", "CONSTRUCTOR_ENTRY", "CONSTRUCTOR_EXIT",
  "VARIABLE_SCOPE_BEGIN", "VARIABLE_ASSIGNMENT", "USER_DEBUG", "EXCEPTION_THROWN",
  "FATAL_ERROR", "SOQL_EXECUTE_BEGIN", "SOQL_EXECUTE_END", "DML_BEGIN", "DML_END",
  "FLOW_START_INTERVIEW_BEGIN", "FLOW_START_INTERVIEW_END", "CALLOUT_REQUEST", "CALLOUT_RESPONSE",
  "VALIDATION_RULE", "WF_RULE_EVAL_BEGIN", "LIMIT_USAGE_FOR_NS", "CUMULATIVE_LIMIT_USAGE"
]);

function parsePayload(type, raw) {
  const payload = { raw };
  const parts = raw.split("|");
  if (type === "VARIABLE_ASSIGNMENT") {
    payload.variable = parts[0] || "";
    payload.reference = parts[1] || "";
    payload.value = parts.slice(2).join("|");
  } else if (type === "USER_DEBUG") {
    payload.level = parts[0] || "";
    payload.message = parts.slice(1).join("|");
  } else if (["METHOD_ENTRY", "METHOD_EXIT", "CONSTRUCTOR_ENTRY", "CONSTRUCTOR_EXIT"].includes(type)) {
    payload.scope = parts[0] || "";
    payload.signature = parts.slice(1).join("|");
  } else if (type === "EXCEPTION_THROWN") {
    payload.exceptionType = parts[0] || "";
    payload.message = parts.slice(1).join("|");
  } else if (type === "FATAL_ERROR") {
    payload.message = raw;
  } else if (type === "SOQL_EXECUTE_BEGIN") {
    const queryMatch = raw.match(/\|SOQL\|([\s\S]+)$/);
    payload.query = queryMatch?.[1] || parts.at(-1) || raw;
  } else if (type === "SOQL_EXECUTE_END") {
    payload.rows = Number(raw.match(/Rows:(\d+)/i)?.[1] || 0);
  } else if (type === "DML_BEGIN") {
    payload.operation = raw.match(/Op:([^|]+)/i)?.[1] || parts[0] || "";
    payload.type = raw.match(/Type:([^|]+)/i)?.[1] || "";
    payload.rows = Number(raw.match(/Rows:(\d+)/i)?.[1] || 0);
  } else if (type === "CALLOUT_REQUEST") {
    payload.endpoint = raw.match(/Endpoint=([^,|]+)/i)?.[1] || raw;
  } else if (type === "CALLOUT_RESPONSE") {
    payload.status = raw.match(/StatusCode=(\d+)/i)?.[1] || "";
  } else if (type.startsWith("FLOW_")) {
    payload.flow = parts.at(-1) || raw;
  }
  return payload;
}

export function parseDebugLog(logText) {
  const events = [];
  const variables = new Map();
  let depth = 0;
  const lines = String(logText || "").split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const match = line.match(/^(\d{2}:\d{2}:\d{2}\.\d+)\s+\((\d+)\)\|([A-Z_]+)(?:\|([\s\S]*))?$/);
    if (!match) continue;
    const [, timestamp, nanos, type, raw = ""] = match;
    if (["METHOD_EXIT", "CONSTRUCTOR_EXIT", "CODE_UNIT_FINISHED"].includes(type)) depth = Math.max(0, depth - 1);
    const payload = parsePayload(type, raw);
    const event = {
      index: events.length,
      sourceLine: index + 1,
      timestamp,
      nanos: Number(nanos),
      type,
      raw,
      depth,
      important: IMPORTANT_TYPES.has(type),
      payload
    };
    if (type === "VARIABLE_ASSIGNMENT" && payload.variable) {
      variables.set(payload.variable, payload.value);
      event.variables = Object.fromEntries(variables);
    }
    events.push(event);
    if (["METHOD_ENTRY", "CONSTRUCTOR_ENTRY", "CODE_UNIT_STARTED"].includes(type)) depth += 1;
  }
  return { events, lineCount: lines.length, eventCount: events.length };
}

function parseLimits(logText) {
  const limits = [];
  const pattern = /^\s*([^:\n]+):\s*([\d.]+)\s+out of\s+([\d.]+)/gim;
  for (const match of String(logText || "").matchAll(pattern)) {
    const used = Number(match[2]);
    const maximum = Number(match[3]);
    limits.push({
      name: match[1].trim(),
      used,
      maximum,
      percent: maximum ? Math.round((used / maximum) * 1000) / 10 : 0
    });
  }
  return limits.sort((a, b) => b.percent - a.percent);
}

export function analyzeDebugLog(logText, parsed = parseDebugLog(logText)) {
  const stats = {
    methods: 0,
    soql: 0,
    soqlRows: 0,
    dml: 0,
    dmlRows: 0,
    callouts: 0,
    exceptions: 0,
    userDebug: 0,
    flows: 0,
    validations: 0
  };
  const queries = [];
  const dml = [];
  const exceptions = [];
  const userDebug = [];
  const callouts = [];
  let currentQuery = null;

  for (const event of parsed.events) {
    if (["METHOD_ENTRY", "CONSTRUCTOR_ENTRY"].includes(event.type)) stats.methods += 1;
    if (event.type === "SOQL_EXECUTE_BEGIN") {
      stats.soql += 1;
      currentQuery = { query: event.payload.query || event.raw, rows: 0, sourceLine: event.sourceLine };
      queries.push(currentQuery);
    } else if (event.type === "SOQL_EXECUTE_END") {
      stats.soqlRows += event.payload.rows || 0;
      if (currentQuery) currentQuery.rows = event.payload.rows || 0;
      currentQuery = null;
    } else if (event.type === "DML_BEGIN") {
      stats.dml += 1;
      stats.dmlRows += event.payload.rows || 0;
      dml.push({ operation: event.payload.operation, type: event.payload.type, rows: event.payload.rows, sourceLine: event.sourceLine });
    } else if (["CALLOUT_REQUEST", "CALLOUT_RESPONSE"].includes(event.type)) {
      if (event.type === "CALLOUT_REQUEST") stats.callouts += 1;
      callouts.push({ type: event.type, summary: eventSummary(event), sourceLine: event.sourceLine });
    } else if (["EXCEPTION_THROWN", "FATAL_ERROR"].includes(event.type)) {
      stats.exceptions += 1;
      exceptions.push({ type: event.payload.exceptionType || event.type, message: event.payload.message || event.raw, sourceLine: event.sourceLine });
    } else if (event.type === "USER_DEBUG") {
      stats.userDebug += 1;
      userDebug.push({ level: event.payload.level, message: event.payload.message, sourceLine: event.sourceLine });
    } else if (event.type.startsWith("FLOW_")) stats.flows += 1;
    else if (event.type === "VALIDATION_RULE") stats.validations += 1;
  }

  const limits = parseLimits(logText);
  const hotspots = limits.filter((limit) => limit.percent >= 50);
  return { stats, queries, dml, exceptions, userDebug, callouts, limits, hotspots };
}

export function eventSummary(event) {
  if (!event) return "";
  const payload = event.payload || {};
  if (event.type === "USER_DEBUG") return `${payload.level || "DEBUG"}: ${payload.message || ""}`;
  if (event.type === "VARIABLE_ASSIGNMENT") return `${payload.variable} = ${payload.value}`;
  if (event.type.includes("METHOD") || event.type.includes("CONSTRUCTOR")) return payload.signature || event.raw;
  if (event.type === "EXCEPTION_THROWN") return `${payload.exceptionType}: ${payload.message}`;
  if (event.type === "FATAL_ERROR") return payload.message || event.raw;
  if (event.type === "SOQL_EXECUTE_BEGIN") return payload.query || event.raw;
  if (event.type === "SOQL_EXECUTE_END") return `${payload.rows || 0} rows`;
  if (event.type === "DML_BEGIN") return `${payload.operation || "DML"} ${payload.type || ""} · ${payload.rows || 0} rows`;
  if (event.type === "CALLOUT_REQUEST") return payload.endpoint || event.raw;
  if (event.type === "CALLOUT_RESPONSE") return payload.status ? `HTTP ${payload.status}` : event.raw;
  return event.raw;
}
