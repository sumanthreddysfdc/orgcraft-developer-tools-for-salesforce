const SALESFORCE_SUFFIXES = [
  ".salesforce.com",
  ".force.com",
  ".salesforce-setup.com",
  ".visualforce.com"
];

export function isSalesforceHost(hostname) {
  const host = String(hostname || "").trim().toLowerCase();
  return SALESFORCE_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
}

export function normalizeApiHost(input) {
  let host = String(input || "").trim().toLowerCase();
  if (!host) return "";

  try {
    if (/^https?:\/\//i.test(host)) host = new URL(host).hostname.toLowerCase();
  } catch {
    return "";
  }

  host = host.replace(/\/$/, "");
  if (host.endsWith(".lightning.force.com")) {
    return host.replace(/\.lightning\.force\.com$/, ".my.salesforce.com");
  }
  if (host.endsWith(".my.salesforce-setup.com")) {
    return host.replace(/\.my\.salesforce-setup\.com$/, ".my.salesforce.com");
  }
  if (host.endsWith(".visualforce.com")) {
    return host.replace(/--c\.[^.]+\.visualforce\.com$/, ".my.salesforce.com");
  }
  return host;
}

export function normalizeInstanceUrl(input) {
  const host = normalizeApiHost(input);
  if (!host || !isSalesforceHost(host)) return "";
  return `https://${host}`;
}

export function flattenRecord(record, prefix = "", output = {}) {
  if (!record || typeof record !== "object") return output;
  for (const [key, value] of Object.entries(record)) {
    if (key === "attributes") continue;
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      flattenRecord(value, path, output);
    } else if (Array.isArray(value)) {
      output[path] = JSON.stringify(value);
    } else {
      output[path] = value;
    }
  }
  return output;
}

export function collectColumns(records) {
  const columns = [];
  const seen = new Set();
  for (const record of records || []) {
    for (const key of Object.keys(record || {})) {
      if (!seen.has(key)) {
        seen.add(key);
        columns.push(key);
      }
    }
  }
  return columns;
}

function csvCell(value) {
  if (value === null || value === undefined) return "";
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(records, columns = collectColumns(records)) {
  const rows = [columns.map(csvCell).join(",")];
  for (const record of records || []) {
    rows.push(columns.map((column) => csvCell(record[column])).join(","));
  }
  return `\uFEFF${rows.join("\r\n")}`;
}

export function inferObjectName(soql) {
  return String(soql || "").match(/\bFROM\s+([A-Za-z][A-Za-z0-9_]*)/i)?.[1] || "query-results";
}

export function formatSoql(soql) {
  let value = String(soql || "").trim().replace(/\s+/g, " ");
  const clauses = ["SELECT", "FROM", "WHERE", "WITH", "GROUP BY", "HAVING", "ORDER BY", "LIMIT", "OFFSET", "FOR", "UPDATE"];
  for (const clause of clauses) {
    const expression = new RegExp(`\\s+${clause.replace(" ", "\\s+")}\\s+`, "ig");
    value = value.replace(expression, `\n${clause} `);
  }
  value = value.replace(/^SELECT\s+/i, "SELECT ");
  return value;
}

export function formatJsonOrXml(input) {
  const text = String(input || "").trim();
  if (!text) return "";
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // Continue with basic XML formatting.
  }
  if (!text.startsWith("<")) throw new Error("Input is not valid JSON or recognizable XML.");
  const normalized = text.replace(/>\s*</g, "><").replace(/</g, "\n<").trim();
  let depth = 0;
  return normalized
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      if (/^<\//.test(line)) depth = Math.max(0, depth - 1);
      const rendered = `${"  ".repeat(depth)}${line}`;
      if (/^<[^!?/][^>]*[^/]?>$/.test(line) && !/<\/[^>]+>$/.test(line)) depth += 1;
      return rendered;
    })
    .join("\n");
}

export function escapeSoqlLiteral(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export function parseSimpleSoql(soql) {
  const text = String(soql || "").trim();
  const match = text.match(/^SELECT\s+([\s\S]+?)\s+FROM\s+([A-Za-z][A-Za-z0-9_]*)(?:\s+WHERE\s+([\s\S]+?))?(?:\s+ORDER\s+BY\s+[\s\S]+|\s+LIMIT\s+\d+|$)/i);
  if (!match) throw new Error("This converter supports a simple SELECT ... FROM ... optional WHERE query.");
  return {
    fields: match[1].split(",").map((field) => field.trim()).filter(Boolean),
    objectName: match[2],
    where: match[3]?.trim() || ""
  };
}

export function soqlToGraphql(soql) {
  const parsed = parseSimpleSoql(soql);
  const fieldTree = {};
  for (const field of parsed.fields) {
    const parts = field.split(".");
    let cursor = fieldTree;
    for (const part of parts) {
      cursor[part] ||= {};
      cursor = cursor[part];
    }
  }
  const render = (tree, depth) => Object.entries(tree).map(([key, children]) => {
    const indent = "  ".repeat(depth);
    if (Object.keys(children).length) return `${indent}${key} {\n${render(children, depth + 1)}\n${indent}}`;
    return `${indent}${key} { value }`;
  }).join("\n");
  return `query SalesforceOpenToolkit {\n  uiapi {\n    query {\n      ${parsed.objectName}(first: 200) {\n        edges {\n          node {\n${render(fieldTree, 6)}\n          }\n        }\n      }\n    }\n  }\n}`;
}

function apexType(value) {
  if (value === null) return "Object";
  if (Array.isArray(value)) return `List<${value.length ? apexType(value[0]) : "Object"}>`;
  if (typeof value === "boolean") return "Boolean";
  if (typeof value === "number") return Number.isInteger(value) ? "Integer" : "Decimal";
  if (typeof value === "object") return "Object";
  return "String";
}

function safeApexName(name) {
  const cleaned = String(name || "field").replace(/[^A-Za-z0-9_]/g, "_");
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `field_${cleaned}`;
}

export function jsonToApex(jsonText, rootClassName = "GeneratedWrapper") {
  const data = JSON.parse(jsonText);
  const classes = [];
  const used = new Set();

  function uniqueClassName(raw) {
    const base = safeApexName(raw).replace(/^./, (char) => char.toUpperCase());
    let name = base || "NestedType";
    let index = 2;
    while (used.has(name)) name = `${base}${index++}`;
    used.add(name);
    return name;
  }

  function buildClass(value, requestedName) {
    const className = uniqueClassName(requestedName);
    const sample = Array.isArray(value) ? (value[0] || {}) : value;
    if (!sample || typeof sample !== "object" || Array.isArray(sample)) return { className, lines: [] };
    const lines = [];
    for (const [key, child] of Object.entries(sample)) {
      let type = apexType(child);
      if (child && typeof child === "object" && !Array.isArray(child)) {
        const nested = buildClass(child, key);
        type = nested.className;
        classes.push(nested);
      } else if (Array.isArray(child) && child.length && child[0] && typeof child[0] === "object") {
        const nested = buildClass(child[0], `${key}Item`);
        type = `List<${nested.className}>`;
        classes.push(nested);
      }
      lines.push(`    public ${type} ${safeApexName(key)};`);
    }
    return { className, lines };
  }

  const root = buildClass(data, rootClassName);
  const nestedText = [...classes].reverse().map((item) =>
    `\n    public class ${item.className} {\n${item.lines.join("\n")}\n    }`
  ).join("\n");
  return `public class ${root.className} {\n${root.lines.join("\n")}\n${nestedText}\n}`;
}

export function lineDiff(leftText, rightText) {
  const left = String(leftText || "").split("\n");
  const right = String(rightText || "").split("\n");
  const rows = [];
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? "";
    const b = right[index] ?? "";
    rows.push({ line: index + 1, left: a, right: b, changed: a !== b });
  }
  return rows;
}

export function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function textDownload(filename, text, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
