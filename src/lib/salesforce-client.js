import {
  bytesToBase64,
  escapeSoqlLiteral,
  isSalesforceHost,
  normalizeApiHost,
  normalizeInstanceUrl
} from "./utils.js";
import { createZip } from "./zip.js";

const REQUEST_TIMEOUT_MS = 45_000;
const MAX_QUERY_RECORDS = 50_000;
const SESSION_STORAGE_KEY = "salesforceOrgCraftManualConnection";
const LAUNCH_CONTEXT_KEY = "salesforceOrgCraftLaunchContext";
let cachedConnection = null;

function sfError(message, code = "UNKNOWN_ERROR", details = null) {
  return Object.assign(new Error(message), { code, details });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function xmlEscape(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

async function activeTab() {
  const stored = await chrome.storage.session.get(LAUNCH_CONTEXT_KEY);
  const launch = stored?.[LAUNCH_CONTEXT_KEY];
  if (launch?.tabId) {
    try {
      const tab = await chrome.tabs.get(launch.tabId);
      if (tab?.id && tab.url && isSalesforceHost(new URL(tab.url).hostname)) return tab;
    } catch { /* The source tab may have been closed. */ }
  }

  const tabs = await chrome.tabs.query({});
  const candidates = tabs
    .filter((tab) => {
      try { return Boolean(tab?.id && tab.url && isSalesforceHost(new URL(tab.url).hostname)); }
      catch { return false; }
    })
    .sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)) || Number(b.lastAccessed || 0) - Number(a.lastAccessed || 0));
  if (!candidates.length) throw sfError("No logged-in Salesforce tab was found. Open Salesforce, then click Auto-detect again.", "NO_SALESFORCE_TAB");
  return candidates[0];
}

async function cookieStoreIdForTab(tabId) {
  const stores = await chrome.cookies.getAllCookieStores();
  return stores.find((store) => store.tabIds.includes(tabId))?.id;
}

async function fetchResponse(url, sessionId, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || REQUEST_TIMEOUT_MS);
  try {
    const headers = new Headers(options.headers || {});
    if (!headers.has("Accept")) headers.set("Accept", options.responseType === "text" ? "text/plain, application/json" : "application/json");
    if (sessionId && !headers.has("Authorization")) headers.set("Authorization", `Bearer ${sessionId}`);
    if (options.body && typeof options.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");

    const response = await fetch(url, {
      method: options.method || "GET",
      headers,
      body: options.body,
      signal: controller.signal
    });

    const contentType = response.headers.get("content-type") || "";
    const responseType = options.responseType || (contentType.includes("json") ? "json" : "text");
    let payload;
    if (responseType === "arrayBuffer") payload = new Uint8Array(await response.arrayBuffer());
    else {
      const text = await response.text();
      if (responseType === "json") {
        try { payload = text ? JSON.parse(text) : null; } catch { payload = text; }
      } else payload = text;
    }

    if (!response.ok) {
      const firstError = Array.isArray(payload) ? payload[0] : payload;
      const message = firstError?.message || firstError?.error_description || firstError?.error ||
        (typeof payload === "string" && payload.slice(0, 500)) || `Salesforce request failed (${response.status}).`;
      const code = firstError?.errorCode || firstError?.error || `HTTP_${response.status}`;
      throw sfError(message, code, payload);
    }
    return { payload, status: response.status, headers: Object.fromEntries(response.headers.entries()) };
  } catch (error) {
    if (error?.name === "AbortError") throw sfError("The Salesforce request timed out.", "REQUEST_TIMEOUT");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson(url, sessionId, options = {}) {
  return (await fetchResponse(url, sessionId, { ...options, responseType: "json" })).payload;
}

async function fetchText(url, sessionId, options = {}) {
  return (await fetchResponse(url, sessionId, { ...options, responseType: "text" })).payload;
}

async function getApiVersions(host) {
  const versions = await fetchJson(`https://${host}/services/data/`, null);
  if (!Array.isArray(versions) || !versions.length) throw sfError("Salesforce API versions could not be discovered.", "NO_API_VERSIONS");
  return versions
    .filter((entry) => Number.isFinite(Number(entry.version)))
    .sort((a, b) => Number(b.version) - Number(a.version));
}

async function validateConnection(connection) {
  // /services/data/ is public. /limits is deliberately used here because it proves
  // that the token is accepted for an authenticated REST API request.
  await fetchJson(
    `https://${connection.instanceHost}/services/data/v${connection.apiVersion}/limits/`,
    connection.sessionId
  );

  let userInfo = null;
  try {
    userInfo = await fetchJson(`https://${connection.instanceHost}/services/oauth2/userinfo`, connection.sessionId);
  } catch {
    try {
      const identity = await fetchJson(
        `https://${connection.instanceHost}/services/data/v${connection.apiVersion}/chatter/users/me`,
        connection.sessionId
      );
      userInfo = {
        user_id: identity.id,
        name: identity.name,
        preferred_username: identity.username,
        organization_id: connection.sessionId.includes("!") ? connection.sessionId.split("!")[0] : null
      };
    } catch {
      // The authenticated limits request is sufficient; identity is optional.
    }
  }
  return { ...connection, userInfo };
}

function activeHostCandidates(hostname) {
  const original = String(hostname || "").toLowerCase();
  const normalized = normalizeApiHost(original);
  const candidates = new Set([normalized, original]);
  if (original.endsWith(".lightning.force.com")) candidates.add(original.replace(/\.lightning\.force\.com$/, ".my.salesforce.com"));
  if (original.endsWith(".my.salesforce-setup.com")) candidates.add(original.replace(/\.my\.salesforce-setup\.com$/, ".my.salesforce.com"));
  return [...candidates].filter((host) => host && isSalesforceHost(host));
}

function cookieHostCandidates(cookies) {
  const candidates = [];
  for (const cookie of cookies) {
    const domain = cookie.domain.replace(/^\./, "").toLowerCase();
    if (isSalesforceHost(domain) && !["salesforce.com", "force.com", "my.salesforce.com", "sandbox.my.salesforce.com"].includes(domain)) {
      candidates.push(normalizeApiHost(domain), domain);
    }
  }
  return [...new Set(candidates.filter(Boolean))];
}

function pairScore(host, cookie, activeHost) {
  const domain = cookie.domain.replace(/^\./, "").toLowerCase();
  let score = 0;
  if (host === normalizeApiHost(activeHost)) score += 100;
  if (host === domain) score += 80;
  if (host.endsWith(`.${domain}`) || domain.endsWith(`.${host}`)) score += 50;
  if (host.includes("sandbox") === domain.includes("sandbox")) score += 10;
  return score;
}

async function discoverBrowserConnection() {
  const tab = await activeTab();
  const tabUrl = new URL(tab.url);
  if (!isSalesforceHost(tabUrl.hostname)) {
    throw sfError("Open a logged-in Salesforce org tab, then click Auto-detect again.", "NOT_SALESFORCE_TAB");
  }

  const storeId = await cookieStoreIdForTab(tab.id);
  const cookies = await chrome.cookies.getAll({ name: "sid", ...(storeId ? { storeId } : {}) });
  if (!cookies.length) throw sfError("No Salesforce sid cookie was found. Sign in to Salesforce and refresh the org tab.", "NO_SALESFORCE_SESSION");

  const hosts = [...new Set([...activeHostCandidates(tabUrl.hostname), ...cookieHostCandidates(cookies)])];
  const pairs = [];
  for (const host of hosts) {
    for (const cookie of cookies) pairs.push({ host, cookie, score: pairScore(host, cookie, tabUrl.hostname) });
  }
  pairs.sort((a, b) => b.score - a.score);

  const attempts = [];
  for (const { host, cookie } of pairs) {
    try {
      const versions = await getApiVersions(host);
      const latest = versions[0];
      const validated = await validateConnection({
        authMode: "browser",
        tabId: tab.id,
        sourceHostname: tabUrl.hostname,
        instanceHost: host,
        sessionId: cookie.value,
        apiVersion: latest.version,
        apiLabel: latest.label
      });
      cachedConnection = validated;
      return validated;
    } catch (error) {
      attempts.push({ host, cookieDomain: cookie.domain, code: error?.code || "CONNECTION_FAILED" });
    }
  }

  throw sfError(
    "Salesforce cookies were found, but none passed an authenticated API request. Refresh the org, verify API Enabled permission, or use the manual Session ID option.",
    "SESSION_VALIDATION_FAILED",
    attempts
  );
}

async function loadManualConnection() {
  const stored = await chrome.storage.session.get(SESSION_STORAGE_KEY);
  const connection = stored?.[SESSION_STORAGE_KEY];
  if (!connection?.instanceHost || !connection?.sessionId) return null;
  return connection;
}

async function saveManualConnection(connection) {
  await chrome.storage.session.set({ [SESSION_STORAGE_KEY]: connection });
}

async function clearManualConnection() {
  await chrome.storage.session.remove(SESSION_STORAGE_KEY);
}

function publicConnection(connection) {
  return {
    authMode: connection.authMode,
    instanceHost: connection.instanceHost,
    sourceHostname: connection.sourceHostname || connection.instanceHost,
    apiVersion: connection.apiVersion,
    apiLabel: connection.apiLabel,
    user: connection.userInfo ? {
      userId: connection.userInfo.user_id || connection.userInfo.userId || connection.userInfo.id,
      organizationId: connection.userInfo.organization_id || connection.userInfo.organizationId,
      name: connection.userInfo.name,
      preferredUsername: connection.userInfo.preferred_username || connection.userInfo.username
    } : null
  };
}

async function currentConnection({ rediscover = true } = {}) {
  if (cachedConnection) return cachedConnection;
  const manual = await loadManualConnection();
  if (manual) {
    try {
      cachedConnection = await validateConnection(manual);
      return cachedConnection;
    } catch (error) {
      if (!rediscover) throw error;
      await clearManualConnection();
    }
  }
  return discoverBrowserConnection();
}

function isInvalidSession(error) {
  return ["INVALID_SESSION_ID", "HTTP_401", "invalid_session_id"].includes(error?.code);
}

async function withConnection(operation) {
  let connection = await currentConnection();
  try {
    return await operation(connection);
  } catch (error) {
    if (connection.authMode === "browser" && isInvalidSession(error)) {
      cachedConnection = null;
      connection = await discoverBrowserConnection();
      return operation(connection);
    }
    throw error;
  }
}

function apiUrl(connection, path) {
  if (/^https?:\/\//i.test(path)) {
    const url = new URL(path);
    if (url.hostname !== connection.instanceHost) throw sfError("External hosts are blocked in the API explorer.", "EXTERNAL_HOST_BLOCKED");
    return url.toString();
  }
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return `https://${connection.instanceHost}${normalizedPath}`;
}

async function authenticatedJson(connection, path, options = {}) {
  return fetchJson(apiUrl(connection, path), connection.sessionId, options);
}

async function toolingQueryAll(connection, soql, maxRecords = 10000) {
  let url = `/services/data/v${connection.apiVersion}/tooling/query/?q=${encodeURIComponent(soql)}`;
  const records = [];
  let totalSize = 0;
  do {
    const page = await authenticatedJson(connection, url);
    totalSize = page.totalSize ?? totalSize;
    records.push(...(page.records || []));
    url = page.done || records.length >= maxRecords ? null : page.nextRecordsUrl;
  } while (url);
  return { records: records.slice(0, maxRecords), totalSize, truncated: records.length > maxRecords };
}

async function restQueryAll(connection, soql, maxRecords = 10000, endpoint = "query") {
  let url = `/services/data/v${connection.apiVersion}/${endpoint}/?q=${encodeURIComponent(soql)}`;
  const records = [];
  let totalSize = 0;
  do {
    const page = await authenticatedJson(connection, url);
    totalSize = page.totalSize ?? totalSize;
    records.push(...(page.records || page.searchRecords || []));
    url = page.done || !page.nextRecordsUrl || records.length >= maxRecords ? null : page.nextRecordsUrl;
  } while (url);
  return { records: records.slice(0, maxRecords), totalSize, truncated: records.length > maxRecords };
}

export async function connectAuto() {
  cachedConnection = null;
  await clearManualConnection();
  return publicConnection(await discoverBrowserConnection());
}

export async function connectManual({ instanceUrl, sessionId, apiVersion }) {
  const normalizedUrl = normalizeInstanceUrl(instanceUrl);
  const token = String(sessionId || "").trim();
  if (!normalizedUrl) throw sfError("Enter a valid Salesforce instance URL, such as https://mydomain.my.salesforce.com.", "INVALID_INSTANCE_URL");
  if (!token || token.length < 20) throw sfError("Paste a complete Salesforce Session ID.", "INVALID_SESSION_ID_INPUT");

  const host = new URL(normalizedUrl).hostname;
  const versions = await getApiVersions(host);
  const selected = apiVersion && versions.find((entry) => entry.version === String(apiVersion)) || versions[0];
  const connection = await validateConnection({
    authMode: "manual",
    sourceHostname: host,
    instanceHost: host,
    sessionId: token,
    apiVersion: selected.version,
    apiLabel: selected.label
  });
  cachedConnection = connection;
  await saveManualConnection(connection);
  return publicConnection(connection);
}

export async function connectionStatus() {
  try {
    return publicConnection(await currentConnection({ rediscover: false }));
  } catch {
    return null;
  }
}

export async function disconnect() {
  cachedConnection = null;
  await clearManualConnection();
  return { disconnected: true };
}

export async function copyCurrentSessionId() {
  const connection = await currentConnection();
  return {
    instanceUrl: `https://${connection.instanceHost}`,
    sessionId: connection.sessionId,
    authMode: connection.authMode
  };
}

export async function describeGlobal() {
  return withConnection(async (connection) => {
    const data = await authenticatedJson(connection, `/services/data/v${connection.apiVersion}/sobjects/`);
    return {
      connection: publicConnection(connection),
      objects: (data.sobjects || []).map((object) => ({
        name: object.name,
        label: object.label,
        labelPlural: object.labelPlural,
        keyPrefix: object.keyPrefix,
        custom: object.custom,
        queryable: object.queryable,
        searchable: object.searchable,
        createable: object.createable,
        updateable: object.updateable,
        deletable: object.deletable
      })).sort((a, b) => a.label.localeCompare(b.label))
    };
  });
}

export async function describeObject(objectName) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(String(objectName || ""))) throw sfError("Invalid Salesforce object API name.", "INVALID_OBJECT_NAME");
  return withConnection(async (connection) => {
    const data = await authenticatedJson(connection, `/services/data/v${connection.apiVersion}/sobjects/${encodeURIComponent(objectName)}/describe/`);
    return {
      connection: publicConnection(connection),
      object: {
        name: data.name,
        label: data.label,
        labelPlural: data.labelPlural,
        custom: data.custom,
        queryable: data.queryable,
        createable: data.createable,
        updateable: data.updateable,
        deletable: data.deletable,
        keyPrefix: data.keyPrefix,
        fields: (data.fields || []).map((field) => ({
          name: field.name,
          label: field.label,
          type: field.type,
          nillable: field.nillable,
          unique: field.unique,
          externalId: field.externalId,
          createable: field.createable,
          updateable: field.updateable,
          filterable: field.filterable,
          sortable: field.sortable,
          groupable: field.groupable,
          length: field.length,
          precision: field.precision,
          scale: field.scale,
          relationshipName: field.relationshipName,
          referenceTo: field.referenceTo || [],
          picklistValues: (field.picklistValues || []).filter((value) => value.active).map((value) => ({ label: value.label, value: value.value }))
        }))
      }
    };
  });
}

export async function runQuery(soql, requestedMax = 2000, options = {}) {
  const query = String(soql || "").trim();
  if (!/^(SELECT|FIND)\b/i.test(query)) throw sfError("Only SOQL SELECT and SOSL FIND queries are accepted in the query workspace.", "READ_ONLY_QUERY_REQUIRED");
  const maxRecords = Math.max(1, Math.min(Number(requestedMax) || 2000, MAX_QUERY_RECORDS));
  const useTooling = Boolean(options?.tooling);
  const includeDeleted = Boolean(options?.queryAll);
  if (useTooling && /^FIND\b/i.test(query)) throw sfError("SOSL is not supported through the Tooling API query endpoint.", "TOOLING_SOSL_UNSUPPORTED");

  return withConnection(async (connection) => {
    const endpoint = useTooling ? "tooling/query" : /^FIND\b/i.test(query) ? "search" : includeDeleted ? "queryAll" : "query";
    let url = `/services/data/v${connection.apiVersion}/${endpoint}/?q=${encodeURIComponent(query)}`;
    const records = [];
    let totalSize = 0;
    let done = false;
    do {
      const page = await authenticatedJson(connection, url);
      totalSize = page.totalSize ?? totalSize;
      records.push(...(page.records || page.searchRecords || []));
      done = page.done !== false || !page.nextRecordsUrl;
      url = !done && records.length < maxRecords ? page.nextRecordsUrl : null;
    } while (url);
    return {
      connection: publicConnection(connection),
      records: records.slice(0, maxRecords),
      totalSize,
      fetchedSize: Math.min(records.length, maxRecords),
      truncated: !done || records.length > maxRecords,
      endpoint
    };
  });
}

export async function queryPlan(soql) {
  const query = String(soql || "").trim();
  if (!/^SELECT\b/i.test(query)) throw sfError("Query Plan supports SOQL SELECT queries only.", "SELECT_QUERY_REQUIRED");
  return withConnection(async (connection) => {
    const result = await authenticatedJson(connection, `/services/data/v${connection.apiVersion}/query/?explain=${encodeURIComponent(query)}`);
    return { connection: publicConnection(connection), result };
  });
}

export async function recordRequest({ operation, objectName, recordId, externalIdField, externalIdValue, body }) {
  const op = String(operation || "GET").toUpperCase();
  const objectApi = String(objectName || "").trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(objectApi)) throw sfError("Enter a valid object API name.", "INVALID_OBJECT_NAME");
  const id = String(recordId || "").trim();
  if (["GET", "UPDATE", "DELETE"].includes(op) && !/^[A-Za-z0-9]{15,18}$/.test(id)) throw sfError("Enter a valid 15- or 18-character Salesforce record ID.", "INVALID_RECORD_ID");

  return withConnection(async (connection) => {
    let path = `/services/data/v${connection.apiVersion}/sobjects/${encodeURIComponent(objectApi)}`;
    let method = "GET";
    let payloadBody;
    if (op === "GET") path += `/${id}`;
    else if (op === "CREATE") { method = "POST"; payloadBody = String(body || "{}"); }
    else if (op === "UPDATE") { method = "PATCH"; path += `/${id}`; payloadBody = String(body || "{}"); }
    else if (op === "DELETE") { method = "DELETE"; path += `/${id}`; }
    else if (op === "UPSERT") {
      const field = String(externalIdField || "").trim();
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(field)) throw sfError("Enter a valid external ID field API name.", "INVALID_EXTERNAL_ID_FIELD");
      if (!String(externalIdValue || "").length) throw sfError("Enter an external ID value.", "EXTERNAL_ID_VALUE_REQUIRED");
      method = "PATCH";
      path += `/${encodeURIComponent(field)}/${encodeURIComponent(String(externalIdValue))}`;
      payloadBody = String(body || "{}");
    } else throw sfError("Unsupported record operation.", "UNSUPPORTED_RECORD_OPERATION");

    if (payloadBody) {
      try { JSON.parse(payloadBody); } catch { throw sfError("Record body must be valid JSON.", "INVALID_RECORD_JSON"); }
    }
    const response = await fetchResponse(apiUrl(connection, path), connection.sessionId, {
      method,
      headers: payloadBody ? { "Content-Type": "application/json" } : {},
      body: payloadBody,
      responseType: "text"
    });
    let parsed = response.payload;
    try { parsed = response.payload ? JSON.parse(response.payload) : null; } catch { /* Keep text. */ }
    return { connection: publicConnection(connection), status: response.status, body: parsed };
  });
}

const CODE_TYPES = {
  ApexClass: { label: "Apex Classes", list: "SELECT Id, Name, NamespacePrefix, ApiVersion, Status, LastModifiedDate FROM ApexClass ORDER BY Name", bodyField: "Body", extension: ".cls", memberType: "ApexClassMember" },
  ApexTrigger: { label: "Apex Triggers", list: "SELECT Id, Name, NamespacePrefix, ApiVersion, Status, TableEnumOrId, LastModifiedDate FROM ApexTrigger ORDER BY Name", bodyField: "Body", extension: ".trigger", memberType: "ApexTriggerMember" },
  ApexPage: { label: "Visualforce Pages", list: "SELECT Id, Name, NamespacePrefix, ApiVersion, MasterLabel, LastModifiedDate FROM ApexPage ORDER BY Name", bodyField: "Markup", extension: ".page", memberType: "ApexPageMember" },
  ApexComponent: { label: "Visualforce Components", list: "SELECT Id, Name, NamespacePrefix, ApiVersion, MasterLabel, LastModifiedDate FROM ApexComponent ORDER BY Name", bodyField: "Markup", extension: ".component", memberType: "ApexComponentMember" },
  LightningComponentBundle: { label: "Lightning Web Components", list: "SELECT Id, DeveloperName, NamespacePrefix, ApiVersion, MasterLabel, LastModifiedDate FROM LightningComponentBundle ORDER BY DeveloperName", bundle: true },
  AuraDefinitionBundle: { label: "Aura Components", list: "SELECT Id, DeveloperName, NamespacePrefix, ApiVersion, MasterLabel, LastModifiedDate FROM AuraDefinitionBundle ORDER BY DeveloperName", bundle: true },
  LightningMessageChannel: { label: "Lightning Message Channels", list: "SELECT Id, DeveloperName, MasterLabel, NamespacePrefix, Description, IsExposed, LastModifiedDate FROM LightningMessageChannel ORDER BY DeveloperName", bodyField: "Metadata", extension: ".messageChannel-meta.xml", readOnly: true },
  LightningTypeBundle: { label: "Lightning Types", connectResource: true, readOnly: true }
};

export async function listCode(type) {
  const config = CODE_TYPES[type];
  if (!config) throw sfError("Unsupported code type.", "UNSUPPORTED_CODE_TYPE");
  return withConnection(async (connection) => {
    if (config.connectResource) {
      const data = await authenticatedJson(connection, `/services/data/v${connection.apiVersion}/connect/lightning-types`);
      const values = data.lightningTypes || data.types || data.items || [];
      return { connection: publicConnection(connection), type, label: config.label, items: values.map((item, index) => ({ id: item.id || item.name || String(index), name: item.name || item.developerName || item.label || `Type ${index + 1}`, raw: item })), readOnly: true };
    }
    const result = await toolingQueryAll(connection, config.list, 20000);
    return {
      connection: publicConnection(connection),
      type,
      label: config.label,
      items: result.records.map((record) => ({
        ...record,
        name: record.Name || record.DeveloperName,
        id: record.Id,
        managed: Boolean(record.NamespacePrefix)
      })),
      readOnly: Boolean(config.readOnly)
    };
  });
}

export async function getCodeItem(type, id) {
  const config = CODE_TYPES[type];
  if (!config) throw sfError("Unsupported code type.", "UNSUPPORTED_CODE_TYPE");
  if (!/^[A-Za-z0-9]{15,18}$/.test(String(id || "")) && !config.connectResource) throw sfError("Invalid component ID.", "INVALID_COMPONENT_ID");

  return withConnection(async (connection) => {
    if (type === "LightningComponentBundle") {
      const query = `SELECT Id, FilePath, Format, Source, LightningComponentBundleId FROM LightningComponentResource WHERE LightningComponentBundleId='${escapeSoqlLiteral(id)}' ORDER BY FilePath`;
      const result = await toolingQueryAll(connection, query, 500);
      return { connection: publicConnection(connection), type, id, files: result.records.map((record) => ({ id: record.Id, name: record.FilePath, path: record.FilePath, format: record.Format, source: record.Source || "", editable: true })) };
    }
    if (type === "AuraDefinitionBundle") {
      const query = `SELECT Id, DefType, Format, Source, AuraDefinitionBundleId FROM AuraDefinition WHERE AuraDefinitionBundleId='${escapeSoqlLiteral(id)}' ORDER BY DefType`;
      const result = await toolingQueryAll(connection, query, 500);
      return { connection: publicConnection(connection), type, id, files: result.records.map((record) => ({ id: record.Id, name: `${record.DefType}.${String(record.Format || "txt").toLowerCase()}`, path: record.DefType, format: record.Format, source: record.Source || "", editable: true })) };
    }
    if (type === "LightningTypeBundle") throw sfError("Lightning Type bundles are edited through Metadata ZIP retrieve/deploy in this release.", "METADATA_ZIP_REQUIRED");

    const fields = ["Id", type.includes("Lightning") ? "DeveloperName" : "Name", config.bodyField].join(", ");
    const query = `SELECT ${fields} FROM ${type} WHERE Id='${escapeSoqlLiteral(id)}' LIMIT 1`;
    const result = await toolingQueryAll(connection, query, 1);
    const record = result.records[0];
    if (!record) throw sfError("The selected component was not found.", "COMPONENT_NOT_FOUND");
    let source = record[config.bodyField];
    if (typeof source === "object") source = JSON.stringify(source, null, 2);
    return {
      connection: publicConnection(connection),
      type,
      id,
      files: [{ id: record.Id, name: `${record.Name || record.DeveloperName}${config.extension}`, path: `${record.Name || record.DeveloperName}${config.extension}`, source: source || "", editable: !config.readOnly }]
    };
  });
}

async function createToolingRecord(connection, objectName, body) {
  return authenticatedJson(connection, `/services/data/v${connection.apiVersion}/tooling/sobjects/${objectName}`, {
    method: "POST",
    body: JSON.stringify(body)
  });
}

async function updateToolingRecord(connection, objectName, id, body) {
  const response = await fetchResponse(apiUrl(connection, `/services/data/v${connection.apiVersion}/tooling/sobjects/${objectName}/${id}`), connection.sessionId, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    responseType: "text"
  });
  return response.payload;
}

async function deleteToolingRecord(connection, objectName, id) {
  await fetchResponse(apiUrl(connection, `/services/data/v${connection.apiVersion}/tooling/sobjects/${objectName}/${id}`), connection.sessionId, { method: "DELETE", responseType: "text" });
}

async function saveThroughMetadataContainer(connection, config, contentEntityId, source) {
  const containerName = `SF_Open_Toolkit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const container = await createToolingRecord(connection, "MetadataContainer", { Name: containerName });
  if (!container?.id) throw sfError("Unable to create a metadata container.", "METADATA_CONTAINER_FAILED", container);
  try {
    const contentField = config.bodyField;
    const member = await createToolingRecord(connection, config.memberType, {
      MetadataContainerId: container.id,
      ContentEntityId: contentEntityId,
      [contentField]: source
    });
    if (!member?.id) throw sfError("Unable to stage the code change.", "METADATA_MEMBER_FAILED", member);
    const request = await createToolingRecord(connection, "ContainerAsyncRequest", {
      MetadataContainerId: container.id,
      IsCheckOnly: false
    });
    if (!request?.id) throw sfError("Unable to start compilation.", "COMPILATION_REQUEST_FAILED", request);

    for (let attempt = 0; attempt < 40; attempt += 1) {
      await sleep(attempt < 4 ? 500 : 1500);
      const result = await toolingQueryAll(connection, `SELECT Id, State, ErrorMsg, CompilerErrors FROM ContainerAsyncRequest WHERE Id='${escapeSoqlLiteral(request.id)}' LIMIT 1`, 1);
      const status = result.records[0];
      if (["Completed", "Failed", "Error", "Aborted"].includes(status?.State)) {
        if (status.State !== "Completed") throw sfError(status.ErrorMsg || "Salesforce compilation failed.", "COMPILATION_FAILED", status.CompilerErrors || status);
        return status;
      }
    }
    throw sfError("Salesforce compilation did not finish before the timeout.", "COMPILATION_TIMEOUT");
  } finally {
    try { await deleteToolingRecord(connection, "MetadataContainer", container.id); } catch { /* best effort */ }
  }
}

export async function saveCode({ type, fileId, parentId, source }) {
  const config = CODE_TYPES[type];
  if (!config || config.readOnly) throw sfError("This metadata type is read-only in the code editor. Use Metadata ZIP deployment instead.", "READ_ONLY_METADATA");
  return withConnection(async (connection) => {
    if (type === "LightningComponentBundle") await updateToolingRecord(connection, "LightningComponentResource", fileId, { Source: source });
    else if (type === "AuraDefinitionBundle") await updateToolingRecord(connection, "AuraDefinition", fileId, { Source: source });
    else await saveThroughMetadataContainer(connection, config, parentId || fileId, source);
    return { connection: publicConnection(connection), saved: true };
  });
}

function metadataPackageXml(type, members, apiVersion) {
  const memberXml = members.map((member) => `    <members>${xmlEscape(member)}</members>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Package xmlns="http://soap.sforce.com/2006/04/metadata">\n  <types>\n${memberXml}\n    <name>${xmlEscape(type)}</name>\n  </types>\n  <version>${xmlEscape(apiVersion)}</version>\n</Package>`;
}

async function startMetadataDeploy(connection, files, options = {}) {
  const zipBase64 = bytesToBase64(createZip(files));
  const testsXml = (options.runTests || []).filter(Boolean).map((name) => `<met:runTests>${xmlEscape(name)}</met:runTests>`).join("");
  const xml = await metadataSoap(connection, "deploy", `<met:deploy><met:ZipFile>${zipBase64}</met:ZipFile><met:DeployOptions><met:allowMissingFiles>false</met:allowMissingFiles><met:autoUpdatePackage>false</met:autoUpdatePackage><met:checkOnly>${Boolean(options.checkOnly)}</met:checkOnly><met:ignoreWarnings>false</met:ignoreWarnings><met:performRetrieve>false</met:performRetrieve><met:purgeOnDelete>false</met:purgeOnDelete><met:rollbackOnError>${options.rollbackOnError !== false}</met:rollbackOnError><met:singlePackage>true</met:singlePackage><met:testLevel>${xmlEscape(options.testLevel || "NoTestRun")}</met:testLevel>${testsXml}</met:DeployOptions></met:deploy>`);
  const id = parseSoapValue(xml, "id");
  if (!id) throw sfError(parseSoapValue(xml, "faultstring") || "Metadata deployment could not be started.", "DEPLOY_START_FAILED", xml);
  return id;
}

export async function createCode({ type, name, source, tableEnumOrId }) {
  const cleanName = String(name || "").trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(cleanName)) throw sfError("Enter a valid Salesforce component name.", "INVALID_COMPONENT_NAME");
  return withConnection(async (connection) => {
    let body;
    if (type === "ApexClass") body = { Name: cleanName, Body: source || `public with sharing class ${cleanName} {\n}`, ApiVersion: Number(connection.apiVersion) };
    else if (type === "ApexTrigger") {
      if (!tableEnumOrId) throw sfError("A trigger requires an object API name.", "TRIGGER_OBJECT_REQUIRED");
      body = { Name: cleanName, TableEnumOrId: tableEnumOrId, Body: source || `trigger ${cleanName} on ${tableEnumOrId} (before insert) {\n}`, ApiVersion: Number(connection.apiVersion) };
    } else if (type === "ApexPage") body = { Name: cleanName, MasterLabel: cleanName, Markup: source || `<apex:page>\n</apex:page>`, ApiVersion: Number(connection.apiVersion) };
    else if (type === "ApexComponent") body = { Name: cleanName, MasterLabel: cleanName, Markup: source || `<apex:component>\n</apex:component>`, ApiVersion: Number(connection.apiVersion) };
    else if (["LightningComponentBundle", "AuraDefinitionBundle", "LightningMessageChannel"].includes(type)) {
      const files = [{ name: "package.xml", data: metadataPackageXml(type, [cleanName], connection.apiVersion) }];
      if (type === "LightningComponentBundle") {
        files.push(
          { name: `lwc/${cleanName}/${cleanName}.html`, data: `<template>\n  <lightning-card title="${cleanName}">\n    <div class="slds-p-around_medium">Hello from ${cleanName}</div>\n  </lightning-card>\n</template>` },
          { name: `lwc/${cleanName}/${cleanName}.js`, data: `import { LightningElement } from 'lwc';\n\nexport default class ${cleanName[0].toUpperCase()+cleanName.slice(1)} extends LightningElement {\n}` },
          { name: `lwc/${cleanName}/${cleanName}.js-meta.xml`, data: `<?xml version="1.0" encoding="UTF-8"?>\n<LightningComponentBundle xmlns="http://soap.sforce.com/2006/04/metadata">\n  <apiVersion>${connection.apiVersion}</apiVersion>\n  <isExposed>true</isExposed>\n  <targets>\n    <target>lightning__AppPage</target>\n    <target>lightning__HomePage</target>\n    <target>lightning__RecordPage</target>\n  </targets>\n</LightningComponentBundle>` }
        );
      } else if (type === "AuraDefinitionBundle") {
        files.push(
          { name: `aura/${cleanName}/${cleanName}.cmp`, data: `<aura:component implements="flexipage:availableForAllPageTypes,force:hasRecordId" access="global">\n  <lightning:card title="${cleanName}">\n    <div class="slds-p-around_medium">Hello from ${cleanName}</div>\n  </lightning:card>\n</aura:component>` },
          { name: `aura/${cleanName}/${cleanName}Controller.js`, data: `({\n  doInit : function(component, event, helper) {\n  }\n})` },
          { name: `aura/${cleanName}/${cleanName}Helper.js`, data: `({\n})` },
          { name: `aura/${cleanName}/${cleanName}.cmp-meta.xml`, data: `<?xml version="1.0" encoding="UTF-8"?>\n<AuraDefinitionBundle xmlns="http://soap.sforce.com/2006/04/metadata">\n  <apiVersion>${connection.apiVersion}</apiVersion>\n  <description>${cleanName}</description>\n</AuraDefinitionBundle>` }
        );
      } else {
        files.push({ name: `messageChannels/${cleanName}.messageChannel-meta.xml`, data: `<?xml version="1.0" encoding="UTF-8"?>\n<LightningMessageChannel xmlns="http://soap.sforce.com/2006/04/metadata">\n  <masterLabel>${cleanName}</masterLabel>\n  <isExposed>true</isExposed>\n  <description>Created with OrgCraft</description>\n</LightningMessageChannel>` });
      }
      const deploymentId = await startMetadataDeploy(connection, files);
      return { connection: publicConnection(connection), created: true, deploymentId, async: true };
    } else throw sfError("Creation for this component type is not supported.", "UNSUPPORTED_COMPONENT_TYPE");
    const result = await createToolingRecord(connection, type, body);
    return { connection: publicConnection(connection), created: true, id: result.id, result };
  });
}

export async function searchOrgCode(searchText) {
  const term = String(searchText || "").trim();
  if (term.length < 2) throw sfError("Enter at least two characters to search org code.", "CODE_SEARCH_TOO_SHORT");
  const lower = term.toLowerCase();
  return withConnection(async (connection) => {
    const specs = [
      {
        type: "ApexClass",
        query: "SELECT Id, Name, Body FROM ApexClass WHERE NamespacePrefix = null ORDER BY Name",
        name: (record) => record.Name,
        source: (record) => record.Body || ""
      },
      {
        type: "ApexTrigger",
        query: "SELECT Id, Name, Body FROM ApexTrigger WHERE NamespacePrefix = null ORDER BY Name",
        name: (record) => record.Name,
        source: (record) => record.Body || ""
      },
      {
        type: "LWC",
        query: "SELECT Id, FilePath, Source, LightningComponentBundleId, LightningComponentBundle.DeveloperName, LightningComponentBundle.NamespacePrefix FROM LightningComponentResource ORDER BY FilePath",
        name: (record) => `${record.LightningComponentBundle?.DeveloperName || "LWC"}/${record.FilePath}`,
        source: (record) => record.LightningComponentBundle?.NamespacePrefix ? "" : (record.Source || "")
      },
      {
        type: "Aura",
        query: "SELECT Id, DefType, Source, AuraDefinitionBundleId, AuraDefinitionBundle.DeveloperName, AuraDefinitionBundle.NamespacePrefix FROM AuraDefinition ORDER BY AuraDefinitionBundle.DeveloperName, DefType",
        name: (record) => `${record.AuraDefinitionBundle?.DeveloperName || "Aura"}/${record.DefType}`,
        source: (record) => record.AuraDefinitionBundle?.NamespacePrefix ? "" : (record.Source || "")
      }
    ];
    const hits = [];
    for (const spec of specs) {
      let result;
      try {
        result = await toolingQueryAll(connection, spec.query, 30000);
      } catch (error) {
        hits.push({ type: spec.type, name: "Search unavailable", line: 0, text: error.message, error: true });
        continue;
      }
      for (const record of result.records) {
        const source = spec.source(record);
        const lines = source.split(/\r?\n/);
        lines.forEach((line, index) => {
          if (line.toLowerCase().includes(lower) && hits.length < 1000) {
            hits.push({
              type: spec.type,
              id: record.Id,
              parentId: record.LightningComponentBundleId || record.AuraDefinitionBundleId || record.Id,
              name: spec.name(record),
              line: index + 1,
              text: line.trim()
            });
          }
        });
      }
    }
    return { connection: publicConnection(connection), term, hits, truncated: hits.length >= 1000 };
  });
}

export async function executeAnonymous(apexBody) {
  const body = String(apexBody || "").trim();
  if (!body) throw sfError("Enter Apex code to execute.", "EMPTY_APEX");
  return withConnection(async (connection) => {
    const result = await authenticatedJson(connection, `/services/data/v${connection.apiVersion}/tooling/executeAnonymous/?anonymousBody=${encodeURIComponent(body)}`);
    return { connection: publicConnection(connection), result };
  });
}

export async function listApexClasses() {
  return withConnection(async (connection) => {
    const result = await toolingQueryAll(connection, "SELECT Id, Name, NamespacePrefix FROM ApexClass ORDER BY Name", 20000);
    return { connection: publicConnection(connection), classes: result.records.map((record) => ({ id: record.Id, name: record.Name, managed: Boolean(record.NamespacePrefix) })) };
  });
}

export async function runApexTests(classIds) {
  const ids = [...new Set((classIds || []).filter((id) => /^[A-Za-z0-9]{15,18}$/.test(id)))];
  if (!ids.length) throw sfError("Select at least one Apex test class.", "NO_TEST_CLASSES");
  return withConnection(async (connection) => {
    const result = await authenticatedJson(connection, `/services/data/v${connection.apiVersion}/tooling/runTestsAsynchronous/`, {
      method: "POST",
      body: JSON.stringify({ classids: ids.join(",") })
    });
    const jobId = typeof result === "string" ? result.replace(/^"|"$/g, "") : result?.id || result;
    return { connection: publicConnection(connection), jobId };
  });
}

export async function getApexTestStatus(jobId) {
  if (!/^[A-Za-z0-9]{15,18}$/.test(String(jobId || ""))) throw sfError("Invalid Apex test job ID.", "INVALID_TEST_JOB");
  return withConnection(async (connection) => {
    const queue = await toolingQueryAll(connection, `SELECT Id, ApexClassId, ApexClass.Name, Status, ExtendedStatus FROM ApexTestQueueItem WHERE ParentJobId='${escapeSoqlLiteral(jobId)}' ORDER BY CreatedDate`, 5000);
    const results = await toolingQueryAll(connection, `SELECT Id, ApexClass.Name, MethodName, Outcome, Message, StackTrace, RunTime FROM ApexTestResult WHERE AsyncApexJobId='${escapeSoqlLiteral(jobId)}' ORDER BY ApexClass.Name, MethodName`, 10000);
    const coverage = await toolingQueryAll(connection, "SELECT ApexClassOrTrigger.Name, NumLinesCovered, NumLinesUncovered, Coverage FROM ApexCodeCoverageAggregate ORDER BY ApexClassOrTrigger.Name", 20000);
    const done = queue.records.length > 0 && queue.records.every((item) => ["Completed", "Failed", "Aborted"].includes(item.Status));
    return { connection: publicConnection(connection), done, queue: queue.records, results: results.records, coverage: coverage.records };
  });
}

export async function getOrgCoverage() {
  return withConnection(async (connection) => {
    const result = await toolingQueryAll(connection, "SELECT PercentCovered FROM ApexOrgWideCoverage LIMIT 1", 1);
    return { connection: publicConnection(connection), percentCovered: Number(result.records[0]?.PercentCovered || 0) };
  });
}

export async function listDebugLogs(filters = {}) {
  return withConnection(async (connection) => {
    const clauses = [];
    const term = String(filters?.search || "").trim();
    if (term) {
      const escaped = escapeSoqlLiteral(term);
      clauses.push(`(Operation LIKE '%${escaped}%' OR Status LIKE '%${escaped}%' OR LogUser.Name LIKE '%${escaped}%')`);
    }
    if (filters?.status) clauses.push(`Status='${escapeSoqlLiteral(filters.status)}'`);
    const where = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(Number(filters?.limit) || 300, 1000));
    const result = await toolingQueryAll(connection, `SELECT Id, LogUserId, LogUser.Name, Operation, Status, DurationMilliseconds, LogLength, StartTime, Application, Request FROM ApexLog${where} ORDER BY StartTime DESC LIMIT ${limit}`, limit);
    return { connection: publicConnection(connection), logs: result.records };
  });
}

export async function getDebugLogBody(logId) {
  if (!/^[A-Za-z0-9]{15,18}$/.test(String(logId || ""))) throw sfError("Invalid debug log ID.", "INVALID_LOG_ID");
  return withConnection(async (connection) => {
    const body = await fetchText(apiUrl(connection, `/services/data/v${connection.apiVersion}/tooling/sobjects/ApexLog/${logId}/Body`), connection.sessionId);
    return { connection: publicConnection(connection), logId, body };
  });
}

export async function getDebugLogBodies(logIds) {
  const ids = [...new Set((logIds || []).filter((id) => /^[A-Za-z0-9]{15,18}$/.test(String(id))))].slice(0, 100);
  if (!ids.length) throw sfError("Select at least one debug log.", "NO_DEBUG_LOGS");
  return withConnection(async (connection) => {
    const logs = [];
    for (const id of ids) {
      try {
        const body = await fetchText(apiUrl(connection, `/services/data/v${connection.apiVersion}/tooling/sobjects/ApexLog/${id}/Body`), connection.sessionId);
        logs.push({ id, body });
      } catch (error) {
        logs.push({ id, error: error.message });
      }
    }
    return { connection: publicConnection(connection), logs };
  });
}

export async function deleteDebugLog(logId) {
  if (!/^[A-Za-z0-9]{15,18}$/.test(String(logId || ""))) throw sfError("Invalid debug log ID.", "INVALID_LOG_ID");
  return withConnection(async (connection) => {
    await deleteToolingRecord(connection, "ApexLog", logId);
    return { connection: publicConnection(connection), deleted: true, logId };
  });
}

export async function enableTraceFlag(minutes = 30, requestedLevels = {}) {
  const duration = Math.max(5, Math.min(Number(minutes) || 30, 1440));
  return withConnection(async (connection) => {
    const userId = publicConnection(connection).user?.userId;
    if (!userId) throw sfError("The current Salesforce user ID could not be determined.", "USER_ID_UNAVAILABLE");
    const allowed = new Set(["NONE", "ERROR", "WARN", "INFO", "DEBUG", "FINE", "FINER", "FINEST"]);
    const level = (name, fallback) => allowed.has(String(requestedLevels?.[name] || "").toUpperCase()) ? String(requestedLevels[name]).toUpperCase() : fallback;
    const debugName = `SF_Open_Toolkit_${level("apexCode", "FINEST")}_${level("database", "INFO")}`.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 40);
    let levels = await toolingQueryAll(connection, `SELECT Id, DeveloperName FROM DebugLevel WHERE DeveloperName='${escapeSoqlLiteral(debugName)}' LIMIT 1`, 1);
    let debugLevelId = levels.records[0]?.Id;
    if (!debugLevelId) {
      const created = await createToolingRecord(connection, "DebugLevel", {
        DeveloperName: debugName,
        MasterLabel: debugName,
        ApexCode: level("apexCode", "FINEST"),
        ApexProfiling: level("apexProfiling", "INFO"),
        Callout: level("callout", "INFO"),
        Database: level("database", "INFO"),
        System: level("system", "DEBUG"),
        Validation: level("validation", "INFO"),
        Visualforce: level("visualforce", "INFO"),
        Workflow: level("workflow", "INFO")
      });
      debugLevelId = created.id;
    }
    const existing = await toolingQueryAll(connection, `SELECT Id FROM TraceFlag WHERE TracedEntityId='${escapeSoqlLiteral(userId)}' AND LogType='USER_DEBUG' ORDER BY ExpirationDate DESC LIMIT 1`, 1);
    const startDate = new Date(Date.now() - 60_000).toISOString();
    const expirationDate = new Date(Date.now() + duration * 60_000).toISOString();
    if (existing.records[0]?.Id) {
      await updateToolingRecord(connection, "TraceFlag", existing.records[0].Id, { StartDate: startDate, ExpirationDate: expirationDate, DebugLevelId: debugLevelId });
      return { connection: publicConnection(connection), traceFlagId: existing.records[0].Id, expirationDate, updated: true, debugLevelId };
    }
    const created = await createToolingRecord(connection, "TraceFlag", {
      TracedEntityId: userId,
      LogType: "USER_DEBUG",
      StartDate: startDate,
      ExpirationDate: expirationDate,
      DebugLevelId: debugLevelId
    });
    return { connection: publicConnection(connection), traceFlagId: created.id, expirationDate, updated: false, debugLevelId };
  });
}


function normalizeCustomApiName(value, suffix = "__c") {
  let name = String(value || "").trim().replace(/\s+/g, "_").replace(/[^A-Za-z0-9_]/g, "_");
  if (!name) return "";
  if (!/^[A-Za-z]/.test(name)) name = `X_${name}`;
  if (suffix && !name.endsWith(suffix)) name += suffix;
  return name;
}

function boolXml(name, value) {
  return `  <${name}>${Boolean(value)}</${name}>`;
}

function fieldXml(definition) {
  const type = String(definition.type || "Text");
  const lines = ["  <fields>", `    <fullName>${xmlEscape(normalizeCustomApiName(definition.apiName))}</fullName>`, `    <label>${xmlEscape(definition.label)}</label>`, `    <type>${xmlEscape(type)}</type>`];
  if (definition.description) lines.push(`    <description>${xmlEscape(definition.description)}</description>`);
  if (definition.helpText) lines.push(`    <inlineHelpText>${xmlEscape(definition.helpText)}</inlineHelpText>`);
  if (["Text", "EncryptedText"].includes(type)) lines.push(`    <length>${Math.max(1, Math.min(Number(definition.length) || 255, type === "EncryptedText" ? 175 : 255))}</length>`);
  if (type === "LongTextArea") {
    lines.push(`    <length>${Math.max(256, Math.min(Number(definition.length) || 32768, 131072))}</length>`);
    lines.push(`    <visibleLines>${Math.max(2, Math.min(Number(definition.visibleLines) || 5, 50))}</visibleLines>`);
  }
  if (["Number", "Currency", "Percent"].includes(type)) {
    const precision = Math.max(1, Math.min(Number(definition.precision) || 18, 18));
    const scale = Math.max(0, Math.min(Number(definition.scale) || 0, precision));
    lines.push(`    <precision>${precision}</precision>`, `    <scale>${scale}</scale>`);
  }
  if (type === "Checkbox") lines.push(`    <defaultValue>${definition.defaultValue === true || String(definition.defaultValue).toLowerCase() === "true"}</defaultValue>`);
  if (["Picklist", "MultiselectPicklist"].includes(type)) {
    const values = String(definition.values || "").split(/\r?\n|,/).map((value) => value.trim()).filter(Boolean);
    if (!values.length) throw sfError("Enter at least one picklist value.", "PICKLIST_VALUES_REQUIRED");
    lines.push("    <valueSet>", `      <restricted>${definition.restricted !== false}</restricted>`, "      <valueSetDefinition>", `        <sorted>${Boolean(definition.sorted)}</sorted>`);
    values.forEach((value, index) => lines.push("        <value>", `          <fullName>${xmlEscape(value)}</fullName>`, `          <default>${index === Number(definition.defaultIndex)}</default>`, `          <label>${xmlEscape(value)}</label>`, "        </value>"));
    lines.push("      </valueSetDefinition>", "    </valueSet>");
    if (type === "MultiselectPicklist") lines.push(`    <visibleLines>${Math.max(2, Math.min(Number(definition.visibleLines) || 4, 50))}</visibleLines>`);
  }
  if (["Lookup", "MasterDetail"].includes(type)) {
    const referenceTo = String(definition.referenceTo || "").trim();
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(referenceTo)) throw sfError("Enter a valid related object API name.", "REFERENCE_OBJECT_REQUIRED");
    const relationshipName = String(definition.relationshipName || definition.label || "Related").replace(/[^A-Za-z0-9_]/g, "_").replace(/^[^A-Za-z]+/, "") || "Related";
    lines.push(`    <referenceTo>${xmlEscape(referenceTo)}</referenceTo>`, `    <relationshipLabel>${xmlEscape(definition.relationshipLabel || `${definition.label}s`)}</relationshipLabel>`, `    <relationshipName>${xmlEscape(relationshipName)}</relationshipName>`);
    if (type === "Lookup") lines.push(`    <deleteConstraint>${xmlEscape(definition.deleteConstraint || "SetNull")}</deleteConstraint>`);
    else lines.push(`    <reparentableMasterDetail>${Boolean(definition.reparentableMasterDetail)}</reparentableMasterDetail>`, `    <writeRequiresMasterRead>${definition.writeRequiresMasterRead !== false}</writeRequiresMasterRead>`);
  }
  if (type === "AutoNumber") {
    lines.push(`    <displayFormat>${xmlEscape(definition.displayFormat || "{0000}")}</displayFormat>`, `    <startingNumber>${Math.max(0, Number(definition.startingNumber) || 1)}</startingNumber>`);
  }
  if (definition.required && !["Checkbox", "MasterDetail"].includes(type)) lines.push("    <required>true</required>");
  if (definition.unique && ["Text", "Number", "Email"].includes(type)) lines.push("    <unique>true</unique>");
  if (definition.externalId && ["Text", "Number", "Email"].includes(type)) lines.push("    <externalId>true</externalId>");
  lines.push("  </fields>");
  return lines.join("\n");
}

export async function createCustomObject(definition = {}) {
  const apiName = normalizeCustomApiName(definition.apiName);
  const label = String(definition.label || "").trim();
  const pluralLabel = String(definition.pluralLabel || "").trim();
  if (!apiName || !label || !pluralLabel) throw sfError("Object API name, label, and plural label are required.", "OBJECT_DEFINITION_REQUIRED");
  return withConnection(async (connection) => {
    const nameFieldType = definition.nameFieldType === "AutoNumber" ? "AutoNumber" : "Text";
    const nameFieldLines = ["  <nameField>", `    <label>${xmlEscape(definition.nameFieldLabel || `${label} Name`)}</label>`, `    <type>${nameFieldType}</type>`];
    if (nameFieldType === "AutoNumber") nameFieldLines.push(`    <displayFormat>${xmlEscape(definition.displayFormat || `${apiName.replace(/__c$/, "")}-{0000}`)}</displayFormat>`, `    <startingNumber>${Math.max(0, Number(definition.startingNumber) || 1)}</startingNumber>`);
    nameFieldLines.push("  </nameField>");
    const objectXml = `<?xml version="1.0" encoding="UTF-8"?>\n<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">\n  <label>${xmlEscape(label)}</label>\n  <pluralLabel>${xmlEscape(pluralLabel)}</pluralLabel>\n${nameFieldLines.join("\n")}\n  <deploymentStatus>${definition.deploymentStatus === "InDevelopment" ? "InDevelopment" : "Deployed"}</deploymentStatus>\n  <sharingModel>${xmlEscape(definition.sharingModel || "ReadWrite")}</sharingModel>\n${boolXml("enableActivities", definition.enableActivities)}\n${boolXml("enableBulkApi", definition.enableBulkApi !== false)}\n${boolXml("enableFeeds", definition.enableFeeds)}\n${boolXml("enableHistory", definition.enableHistory)}\n${boolXml("enableReports", definition.enableReports !== false)}\n${boolXml("enableSearch", definition.enableSearch !== false)}\n${boolXml("enableSharing", true)}\n${boolXml("enableStreamingApi", definition.enableStreamingApi !== false)}\n</CustomObject>`;
    const files = [
      { name: "package.xml", data: metadataPackageXml("CustomObject", [apiName], connection.apiVersion) },
      { name: `objects/${apiName}.object`, data: objectXml }
    ];
    const deploymentId = await startMetadataDeploy(connection, files, { checkOnly: Boolean(definition.checkOnly) });
    return { connection: publicConnection(connection), deploymentId, apiName, files: files.map((file) => ({ name: file.name, data: file.data })) };
  });
}

export async function createCustomField(definition = {}) {
  const objectName = String(definition.objectName || "").trim();
  const apiName = normalizeCustomApiName(definition.apiName);
  const label = String(definition.label || "").trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(objectName) || !apiName || !label) throw sfError("Object API name, field API name, and label are required.", "FIELD_DEFINITION_REQUIRED");
  return withConnection(async (connection) => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">\n${fieldXml({ ...definition, apiName, label })}\n</CustomObject>`;
    const member = `${objectName}.${apiName}`;
    const files = [
      { name: "package.xml", data: metadataPackageXml("CustomField", [member], connection.apiVersion) },
      { name: `objects/${objectName}.object`, data: xml }
    ];
    const deploymentId = await startMetadataDeploy(connection, files, { checkOnly: Boolean(definition.checkOnly) });
    return { connection: publicConnection(connection), deploymentId, objectName, apiName, files: files.map((file) => ({ name: file.name, data: file.data })) };
  });
}

export async function dashboard() {
  return withConnection(async (connection) => {
    const [limits, orgResult, failedJobs, coverage] = await Promise.all([
      authenticatedJson(connection, `/services/data/v${connection.apiVersion}/limits/`),
      restQueryAll(connection, "SELECT Id, Name, OrganizationType, InstanceName, IsSandbox, TrialExpirationDate FROM Organization LIMIT 1", 1),
      restQueryAll(connection, "SELECT Id, ApexClass.Name, JobType, Status, ExtendedStatus, NumberOfErrors, CreatedDate, CompletedDate FROM AsyncApexJob WHERE Status IN ('Failed','Aborted') ORDER BY CreatedDate DESC LIMIT 10", 10).catch(() => ({ records: [] })),
      toolingQueryAll(connection, "SELECT PercentCovered FROM ApexOrgWideCoverage LIMIT 1", 1).catch(() => ({ records: [] }))
    ]);
    const org = orgResult.records[0] || null;
    return {
      connection: publicConnection(connection),
      org,
      limits,
      failedJobs: failedJobs.records,
      coverage: Number(coverage.records[0]?.PercentCovered || 0)
    };
  });
}

export async function listJobs() {
  return withConnection(async (connection) => {
    const [asyncJobs, scheduledJobs, flexQueue] = await Promise.all([
      restQueryAll(connection, "SELECT Id, ApexClass.Name, JobType, Status, ExtendedStatus, JobItemsProcessed, TotalJobItems, NumberOfErrors, MethodName, ParentJobId, CreatedDate, CompletedDate FROM AsyncApexJob ORDER BY CreatedDate DESC LIMIT 200", 200),
      restQueryAll(connection, "SELECT Id, CronJobDetail.Name, CronExpression, State, NextFireTime, PreviousFireTime, TimesTriggered, StartTime, EndTime FROM CronTrigger ORDER BY NextFireTime ASC NULLS LAST LIMIT 200", 200),
      toolingQueryAll(connection, "SELECT Id, ApexClassId, ApexClass.Name, JobType, Status, Position, CreatedDate FROM ApexFlexQueueItem ORDER BY Position ASC LIMIT 200", 200).catch(() => ({ records: [] }))
    ]);
    return { connection: publicConnection(connection), asyncJobs: asyncJobs.records, scheduledJobs: scheduledJobs.records, flexQueue: flexQueue.records };
  });
}

export async function abortJob(jobId) {
  if (!/^[A-Za-z0-9]{15,18}$/.test(String(jobId || ""))) throw sfError("Invalid Salesforce job ID.", "INVALID_JOB_ID");
  return executeAnonymous(`System.abortJob('${escapeSoqlLiteral(jobId)}');`);
}

export async function accessReport(objectName) {
  const objectApi = String(objectName || "").trim();
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(objectApi)) throw sfError("Enter a valid object API name.", "INVALID_OBJECT_NAME");
  return withConnection(async (connection) => {
    const userId = publicConnection(connection).user?.userId;
    if (!userId) throw sfError("The current Salesforce user ID could not be determined.", "USER_ID_UNAVAILABLE");
    const user = await restQueryAll(connection, `SELECT Id, ProfileId, Profile.Name FROM User WHERE Id='${escapeSoqlLiteral(userId)}' LIMIT 1`, 1);
    const assignments = await restQueryAll(connection, `SELECT PermissionSetId, PermissionSet.Name, PermissionSet.Label, PermissionSet.IsOwnedByProfile, PermissionSet.ProfileId FROM PermissionSetAssignment WHERE AssigneeId='${escapeSoqlLiteral(userId)}'`, 5000);
    const profileId = user.records[0]?.ProfileId;
    let profilePermissionSet = { records: [] };
    if (profileId) profilePermissionSet = await restQueryAll(connection, `SELECT Id, Name, Label, IsOwnedByProfile, ProfileId FROM PermissionSet WHERE ProfileId='${escapeSoqlLiteral(profileId)}' LIMIT 1`, 1);
    const sources = [];
    for (const row of assignments.records) sources.push({ id: row.PermissionSetId, name: row.PermissionSet?.Name, label: row.PermissionSet?.Label, profileOwned: row.PermissionSet?.IsOwnedByProfile });
    for (const row of profilePermissionSet.records) if (!sources.some((item) => item.id === row.Id)) sources.push({ id: row.Id, name: row.Name, label: row.Label, profileOwned: true });
    const ids = sources.map((item) => item.id).filter(Boolean);
    if (!ids.length) return { connection: publicConnection(connection), user: user.records[0], objectName: objectApi, sources, objectPermissions: null, fields: [] };
    const inClause = ids.map((id) => `'${escapeSoqlLiteral(id)}'`).join(",");
    const [objectPermissions, fieldPermissions] = await Promise.all([
      restQueryAll(connection, `SELECT ParentId, PermissionsCreate, PermissionsRead, PermissionsEdit, PermissionsDelete, PermissionsViewAllRecords, PermissionsModifyAllRecords FROM ObjectPermissions WHERE SobjectType='${escapeSoqlLiteral(objectApi)}' AND ParentId IN (${inClause})`, 5000),
      restQueryAll(connection, `SELECT ParentId, Field, PermissionsRead, PermissionsEdit FROM FieldPermissions WHERE SobjectType='${escapeSoqlLiteral(objectApi)}' AND ParentId IN (${inClause}) ORDER BY Field`, 50000)
    ]);
    const aggregate = { create: false, read: false, edit: false, delete: false, viewAll: false, modifyAll: false };
    objectPermissions.records.forEach((row) => {
      aggregate.create ||= row.PermissionsCreate;
      aggregate.read ||= row.PermissionsRead;
      aggregate.edit ||= row.PermissionsEdit;
      aggregate.delete ||= row.PermissionsDelete;
      aggregate.viewAll ||= row.PermissionsViewAllRecords;
      aggregate.modifyAll ||= row.PermissionsModifyAllRecords;
    });
    const fields = new Map();
    fieldPermissions.records.forEach((row) => {
      const current = fields.get(row.Field) || { field: row.Field, read: false, edit: false, sources: [] };
      current.read ||= row.PermissionsRead;
      current.edit ||= row.PermissionsEdit;
      current.sources.push({ permissionSetId: row.ParentId, read: row.PermissionsRead, edit: row.PermissionsEdit });
      fields.set(row.Field, current);
    });
    return { connection: publicConnection(connection), user: user.records[0], objectName: objectApi, sources, objectPermissions: aggregate, fields: [...fields.values()] };
  });
}

export async function restRequest({ method, path, body, headers }) {
  return withConnection(async (connection) => {
    let payloadBody;
    if (body !== undefined && body !== null && String(body).length) payloadBody = String(body);
    const response = await fetchResponse(apiUrl(connection, path), connection.sessionId, {
      method: String(method || "GET").toUpperCase(),
      headers: headers || {},
      body: payloadBody,
      responseType: "text"
    });
    let parsed = response.payload;
    try { parsed = response.payload ? JSON.parse(response.payload) : null; } catch { /* keep text */ }
    return { connection: publicConnection(connection), status: response.status, headers: response.headers, body: parsed };
  });
}

export async function graphqlRequest({ query, variables }) {
  const document = String(query || "").trim();
  if (!document) throw sfError("Enter a GraphQL query.", "EMPTY_GRAPHQL");
  return withConnection(async (connection) => {
    const result = await authenticatedJson(connection, `/services/data/v${connection.apiVersion}/graphql`, {
      method: "POST",
      body: JSON.stringify({ query: document, variables: variables || {} })
    });
    return { connection: publicConnection(connection), result };
  });
}

function parseSoapValue(xml, tag) {
  return xml.match(new RegExp(`<(?:\\w+:)?${tag}[^>]*>([\\s\\S]*?)<\\/(?:\\w+:)?${tag}>`, "i"))?.[1]?.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&") || null;
}

async function metadataSoap(connection, action, bodyXml) {
  const envelope = `<?xml version="1.0" encoding="UTF-8"?>\n<env:Envelope xmlns:env="http://schemas.xmlsoap.org/soap/envelope/" xmlns:met="http://soap.sforce.com/2006/04/metadata">\n<env:Header><met:SessionHeader><met:sessionId>${xmlEscape(connection.sessionId)}</met:sessionId></met:SessionHeader></env:Header>\n<env:Body>${bodyXml}</env:Body></env:Envelope>`;
  return fetchText(`https://${connection.instanceHost}/services/Soap/m/${connection.apiVersion}`, connection.sessionId, {
    method: "POST",
    headers: { "Content-Type": "text/xml; charset=UTF-8", SOAPAction: action },
    body: envelope,
    timeoutMs: 120_000
  });
}

export async function deployMetadataZip({ zipBase64, checkOnly = false, rollbackOnError = true, testLevel = "NoTestRun", runTests = [] }) {
  if (!zipBase64) throw sfError("Choose a metadata ZIP file.", "EMPTY_DEPLOY_ZIP");
  return withConnection(async (connection) => {
    const testsXml = (runTests || []).filter(Boolean).map((name) => `<met:runTests>${xmlEscape(name)}</met:runTests>`).join("");
    const xml = await metadataSoap(connection, "deploy", `<met:deploy><met:ZipFile>${zipBase64}</met:ZipFile><met:DeployOptions><met:allowMissingFiles>false</met:allowMissingFiles><met:autoUpdatePackage>false</met:autoUpdatePackage><met:checkOnly>${Boolean(checkOnly)}</met:checkOnly><met:ignoreWarnings>false</met:ignoreWarnings><met:performRetrieve>false</met:performRetrieve><met:purgeOnDelete>false</met:purgeOnDelete><met:rollbackOnError>${Boolean(rollbackOnError)}</met:rollbackOnError><met:singlePackage>true</met:singlePackage><met:testLevel>${xmlEscape(testLevel)}</met:testLevel>${testsXml}</met:DeployOptions></met:deploy>`);
    const id = parseSoapValue(xml, "id");
    if (!id) throw sfError(parseSoapValue(xml, "faultstring") || "Metadata deployment could not be started.", "DEPLOY_START_FAILED", xml);
    return { connection: publicConnection(connection), id };
  });
}

export async function checkDeployStatus(id) {
  if (!/^[A-Za-z0-9]{15,18}$/.test(String(id || ""))) throw sfError("Invalid deployment ID.", "INVALID_DEPLOY_ID");
  return withConnection(async (connection) => {
    const xml = await metadataSoap(connection, "checkDeployStatus", `<met:checkDeployStatus><met:asyncProcessId>${xmlEscape(id)}</met:asyncProcessId><met:includeDetails>true</met:includeDetails></met:checkDeployStatus>`);
    const status = parseSoapValue(xml, "status");
    const done = parseSoapValue(xml, "done") === "true";
    const success = parseSoapValue(xml, "success") === "true";
    const numberComponentErrors = Number(parseSoapValue(xml, "numberComponentErrors") || 0);
    const numberTestErrors = Number(parseSoapValue(xml, "numberTestErrors") || 0);
    const errorMessage = parseSoapValue(xml, "errorMessage") || parseSoapValue(xml, "problem") || null;
    return { connection: publicConnection(connection), id, status, done, success, numberComponentErrors, numberTestErrors, errorMessage, rawXml: xml };
  });
}

export function serializeError(error) {
  return {
    code: error?.code || "UNKNOWN_ERROR",
    message: error?.message || String(error || "Unknown error"),
    details: error?.details || null
  };
}
