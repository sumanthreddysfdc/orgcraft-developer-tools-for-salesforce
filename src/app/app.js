import {
  bytesToBase64,
  collectColumns,
  flattenRecord,
  formatJsonOrXml,
  formatSoql,
  inferObjectName,
  jsonToApex,
  lineDiff,
  soqlToGraphql,
  textDownload,
  toCsv
} from "../lib/utils.js";
import { analyzeDebugLog, eventSummary, parseDebugLog } from "../lib/debug-log.js";
import { createZip } from "../lib/zip.js";

const $ = (id) => document.getElementById(id);
const elements = {};
for (const node of document.querySelectorAll("[id]")) elements[node.id] = node;

const state = {
  connection: null,
  queryRecords: [],
  queryColumns: [],
  objects: [],
  selectedObject: null,
  codeItems: [],
  selectedCodeItem: null,
  codeFiles: [],
  activeCodeFileId: null,
  codeType: "ApexClass",
  testClasses: [],
  testJobId: null,
  debugLogs: [],
  selectedLog: null,
  rawDebugLog: "",
  debugEvents: [],
  filteredDebugEvents: [],
  activeDebugEventIndex: -1,
  debugAnalysis: null,
  debugAutoRefreshTimer: null,
  deployId: null,
  launchContext: null,
  sessionRevealClearTimer: null,
  jobs: { asyncJobs: [], scheduledJobs: [], flexQueue: [] }
};

function sendMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
      else resolve(response);
    });
  });
}

function responseError(response) {
  const error = response?.error;
  const details = Array.isArray(error?.details)
    ? `\n${error.details.slice(0, 4).map((item) => `${item.host || ""} ${item.code || ""}`.trim()).join("\n")}`
    : "";
  return new Error(`${error?.message || "The operation failed."}${details}`);
}

async function request(message) {
  const response = await sendMessage(message);
  if (!response?.ok) throw responseError(response);
  if (response.data?.connection) renderConnection(response.data.connection);
  return response.data;
}

function setBusy(button, busy, busyText) {
  if (!button) return;
  if (!button.dataset.defaultText) button.dataset.defaultText = button.textContent;
  button.disabled = Boolean(busy);
  button.textContent = busy ? busyText : button.dataset.defaultText;
}

function setStatus(element, message, type = "") {
  element.textContent = message || "";
  element.classList.toggle("error", type === "error");
  element.classList.toggle("success", type === "success");
}

function notice(message, type = "success", timeout = 5000) {
  elements.globalNotice.textContent = message;
  elements.globalNotice.className = `notice visible ${type}`;
  if (timeout) setTimeout(() => {
    if (elements.globalNotice.textContent === message) elements.globalNotice.className = "notice";
  }, timeout);
}

function selectTextField(element) {
  if (!element) return;
  element.focus();
  element.select();
  if (typeof element.setSelectionRange === "function") {
    element.setSelectionRange(0, element.value.length);
  }
}

function legacyCopyText(text, sourceElement = null) {
  const value = String(text ?? "");
  if (!value) return false;

  let element = sourceElement;
  let temporary = false;
  if (!element) {
    element = document.createElement("textarea");
    element.value = value;
    element.setAttribute("readonly", "");
    element.style.position = "fixed";
    element.style.left = "-10000px";
    element.style.top = "0";
    element.style.opacity = "0";
    document.body.append(element);
    temporary = true;
  }

  selectTextField(element);
  let copied = false;
  try {
    copied = Boolean(document.execCommand("copy"));
  } catch {
    copied = false;
  }

  if (temporary) element.remove();
  return copied;
}

async function copyText(text, sourceElement = null) {
  const value = String(text ?? "");
  if (!value) return false;

  try {
    window.focus();
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Some Chrome configurations reject Clipboard API calls after an
    // asynchronous extension message. The selectable-field fallback below
    // keeps the Session ID copyable in those environments.
  }

  return legacyCopyText(value, sourceElement);
}

function clearVisibleSession() {
  if (state.sessionRevealClearTimer) {
    clearTimeout(state.sessionRevealClearTimer);
    state.sessionRevealClearTimer = null;
  }
  elements.currentSessionIdOutput.value = "";
  elements.currentSessionInstanceUrl.value = "";
  elements.currentSessionTools.hidden = true;
}

function scheduleVisibleSessionClear() {
  if (state.sessionRevealClearTimer) clearTimeout(state.sessionRevealClearTimer);
  state.sessionRevealClearTimer = setTimeout(() => {
    clearVisibleSession();
    setStatus(elements.connectionDialogStatus, "The displayed Session ID was automatically cleared.", "success");
  }, 60_000);
}

async function copyVisibleSession() {
  const sessionId = elements.currentSessionIdOutput.value;
  if (!sessionId) {
    setStatus(elements.connectionDialogStatus, "Reveal the current Session ID first.", "error");
    return;
  }

  const copied = await copyText(sessionId, elements.currentSessionIdOutput);
  if (copied) {
    setStatus(elements.connectionDialogStatus, "Session ID copied. Treat it like a password and clear your clipboard after use.", "success");
  } else {
    selectTextField(elements.currentSessionIdOutput);
    const shortcut = navigator.platform?.toLowerCase().includes("mac") ? "Command+C" : "Ctrl+C";
    setStatus(elements.connectionDialogStatus, `Chrome blocked automatic copying. The complete Session ID is selected; press ${shortcut}.`, "error");
  }
  scheduleVisibleSessionClear();
}

function renderConnection(connection) {
  state.connection = connection || null;
  if (!connection) {
    elements.connectionSummary.textContent = "Not connected";
    elements.connectionButton.textContent = "Connect";
    return;
  }
  const user = connection.user?.preferredUsername || connection.user?.name;
  const mode = connection.authMode === "manual" ? "Manual Session ID" : "Browser session";
  elements.connectionSummary.textContent = `${user ? `${user} · ` : ""}${connection.instanceHost} · API ${connection.apiVersion} · ${mode}`;
  elements.connectionButton.textContent = "Connection";
  if (/\/services\/data\/v\d+(?:\.\d+)?\//.test(elements.restPath.value)) {
    elements.restPath.value = elements.restPath.value.replace(/\/services\/data\/v\d+(?:\.\d+)?\//, `/services/data/v${connection.apiVersion}/`);
  }
}

function switchPanel(panelId) {
  for (const tab of document.querySelectorAll(".tab")) tab.classList.toggle("active", tab.dataset.panel === panelId);
  for (const panel of document.querySelectorAll(".panel")) panel.classList.toggle("active", panel.id === panelId);
}

async function initializeConnection() {
  try {
    const status = await sendMessage({ type: "connection:status" });
    if (status?.ok && status.data) {
      renderConnection(status.data);
      loadDashboard();
      return;
    }
    const auto = await sendMessage({ type: "connection:auto" });
    if (auto?.ok) {
      renderConnection(auto.data);
      setStatus(elements.queryStatus, "Connected. Ready to run a query.");
      loadDashboard();
    } else {
      renderConnection(null);
      setStatus(elements.queryStatus, auto?.error?.message || "Connect to Salesforce to run a query.");
    }
  } catch {
    renderConnection(null);
  }
}

async function loadLaunchContext() {
  try {
    const response = await sendMessage({ type: "connection:launchContext" });
    if (response?.ok) state.launchContext = response.data;
  } catch { state.launchContext = null; }
  return state.launchContext;
}

async function prefillManualInstance() {
  try {
    const context = state.launchContext || await loadLaunchContext();
    if (context?.url) {
      const url = new URL(context.url);
      let host = url.hostname;
      if (host.endsWith(".lightning.force.com")) host = host.replace(/\.lightning\.force\.com$/, ".my.salesforce.com");
      if (host.endsWith(".my.salesforce-setup.com")) host = host.replace(/\.my\.salesforce-setup\.com$/, ".my.salesforce.com");
      if (host.includes("salesforce") || host.endsWith("force.com")) elements.manualInstanceUrl.value = `https://${host}`;
    }
  } catch { /* optional */ }
}

async function autoConnect() {
  setBusy(elements.autoConnectButton, true, "Connecting…");
  setStatus(elements.connectionDialogStatus, "Testing the active Salesforce browser session…");
  try {
    const connection = await request({ type: "connection:auto" });
    renderConnection(connection);
    setStatus(elements.connectionDialogStatus, "Connected with an authenticated Salesforce API session.", "success");
    notice("Salesforce connection verified.");
    loadDashboard();
    setTimeout(() => elements.connectionDialog.close(), 500);
  } catch (error) {
    setStatus(elements.connectionDialogStatus, error.message, "error");
  } finally {
    setBusy(elements.autoConnectButton, false, "Connecting…");
  }
}

async function manualConnect() {
  const instanceUrl = elements.manualInstanceUrl.value.trim();
  const sessionId = elements.manualSessionId.value.trim();
  setBusy(elements.manualConnectButton, true, "Connecting…");
  setStatus(elements.connectionDialogStatus, "Validating the pasted Session ID with Salesforce…");
  try {
    const connection = await request({ type: "connection:manual", instanceUrl, sessionId });
    elements.manualSessionId.value = "";
    renderConnection(connection);
    setStatus(elements.connectionDialogStatus, "Session ID validated. It is held only for this Chrome session.", "success");
    notice("Connected using the pasted Salesforce Session ID.");
    loadDashboard();
    setTimeout(() => elements.connectionDialog.close(), 500);
  } catch (error) {
    setStatus(elements.connectionDialogStatus, error.message, "error");
  } finally {
    setBusy(elements.manualConnectButton, false, "Connecting…");
  }
}

async function disconnectConnection() {
  try {
    await request({ type: "connection:disconnect" });
    renderConnection(null);
    elements.manualSessionId.value = "";
    clearVisibleSession();
    setStatus(elements.connectionDialogStatus, "Connection cleared.", "success");
    notice("Salesforce connection cleared.", "warning");
  } catch (error) {
    setStatus(elements.connectionDialogStatus, error.message, "error");
  }
}

async function copyCurrentSession() {
  const confirmed = window.confirm("A Salesforce Session ID grants API access as your user. Reveal it only when you understand the risk. Never share it in chat, email, tickets, screenshots, or source code. Reveal and attempt to copy it now?");
  if (!confirmed) return;

  setBusy(elements.copySessionButton, true, "Loading…");
  try {
    const response = await sendMessage({ type: "connection:copySession" });
    if (!response?.ok) throw responseError(response);

    elements.manualInstanceUrl.value = response.data.instanceUrl;
    elements.currentSessionInstanceUrl.value = response.data.instanceUrl;
    elements.currentSessionIdOutput.value = response.data.sessionId;
    elements.currentSessionTools.hidden = false;
    scheduleVisibleSessionClear();

    const copied = await copyText(response.data.sessionId, elements.currentSessionIdOutput);
    if (copied) {
      setStatus(elements.connectionDialogStatus, "Session ID revealed and copied. It will be cleared from this screen in 60 seconds.", "success");
    } else {
      selectTextField(elements.currentSessionIdOutput);
      const shortcut = navigator.platform?.toLowerCase().includes("mac") ? "Command+C" : "Ctrl+C";
      setStatus(elements.connectionDialogStatus, `Session ID revealed and selected. Press ${shortcut}, or use the Copy Session ID button below.`, "success");
    }
  } catch (error) {
    clearVisibleSession();
    setStatus(elements.connectionDialogStatus, error.message, "error");
  } finally {
    setBusy(elements.copySessionButton, false, "Loading…");
  }
}

function renderResults(records) {
  elements.resultsContainer.replaceChildren();
  if (!records.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "The query returned no records.";
    elements.resultsContainer.append(empty);
    return;
  }
  const displayRecords = records.slice(0, 500);
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const headerRow = document.createElement("tr");
  for (const column of state.queryColumns) {
    const th = document.createElement("th");
    th.textContent = column;
    th.title = column;
    headerRow.append(th);
  }
  thead.append(headerRow);
  const tbody = document.createElement("tbody");
  for (const record of displayRecords) {
    const row = document.createElement("tr");
    for (const column of state.queryColumns) {
      const cell = document.createElement("td");
      const value = record[column];
      cell.textContent = value === null || value === undefined ? "" : String(value);
      cell.title = cell.textContent;
      row.append(cell);
    }
    tbody.append(row);
  }
  table.append(thead, tbody);
  elements.resultsContainer.append(table);
}

async function saveHistory(soql, host) {
  const stored = await chrome.storage.local.get({ queryHistory: [] });
  const history = [
    { id: crypto.randomUUID(), soql, host, timestamp: new Date().toISOString() },
    ...stored.queryHistory.filter((item) => item.soql !== soql || item.host !== host)
  ].slice(0, 50);
  await chrome.storage.local.set({ queryHistory: history });
  renderHistory(history);
}

async function runQuery() {
  const soql = elements.soqlEditor.value.trim();
  if (!soql) return setStatus(elements.queryStatus, "Enter a SOQL or SOSL query first.", "error");
  setBusy(elements.runQueryButton, true, "Running…");
  elements.exportCsvButton.disabled = true;
  setStatus(elements.queryStatus, "Running query…");
  try {
    const data = await request({
      type: "sf:query",
      soql,
      maxRecords: Number(elements.maxRecords.value),
      options: { queryAll: elements.queryAllToggle.checked, tooling: elements.toolingQueryToggle.checked }
    });
    state.queryRecords = data.records.map((record) => flattenRecord(record));
    state.queryColumns = collectColumns(state.queryRecords);
    renderResults(state.queryRecords);
    const cap = data.truncated ? " Results were capped by the selected maximum." : "";
    const note = state.queryRecords.length > 500 ? " The table shows 500 rows; CSV includes all fetched rows." : "";
    setStatus(elements.queryStatus, `${data.fetchedSize.toLocaleString()} fetched of ${data.totalSize.toLocaleString()} total via ${data.endpoint}.${cap}${note}`, "success");
    elements.exportCsvButton.disabled = !state.queryRecords.length;
    await saveHistory(soql, data.connection.instanceHost);
  } catch (error) {
    state.queryRecords = [];
    state.queryColumns = [];
    elements.resultsContainer.innerHTML = '<div class="empty-state">No results to display.</div>';
    setStatus(elements.queryStatus, error.message, "error");
  } finally {
    setBusy(elements.runQueryButton, false, "Running…");
  }
}

function exportCsv() {
  if (!state.queryRecords.length) return;
  const csv = toCsv(state.queryRecords, state.queryColumns);
  const objectName = inferObjectName(elements.soqlEditor.value).replace(/[^A-Za-z0-9_-]+/g, "-");
  textDownload(`${objectName}-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`, csv, "text/csv;charset=utf-8");
}


function formatCellValue(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

function renderTable(container, records, columns, options = {}) {
  container.replaceChildren();
  if (!records?.length) {
    container.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: options.emptyText || "No records." }));
    return;
  }
  const table = document.createElement("table");
  const thead = document.createElement("thead");
  const header = document.createElement("tr");
  for (const column of columns) {
    const th = document.createElement("th");
    th.textContent = typeof column === "string" ? column : column.label;
    header.append(th);
  }
  if (options.actionLabel) {
    const th = document.createElement("th");
    th.textContent = options.actionLabel;
    header.append(th);
  }
  thead.append(header);
  const tbody = document.createElement("tbody");
  records.forEach((record) => {
    const row = document.createElement("tr");
    columns.forEach((column) => {
      const descriptor = typeof column === "string" ? { key: column } : column;
      const td = document.createElement("td");
      const value = descriptor.value ? descriptor.value(record) : descriptor.key.split(".").reduce((current, key) => current?.[key], record);
      td.textContent = descriptor.format ? descriptor.format(value, record) : formatCellValue(value);
      td.title = td.textContent;
      row.append(td);
    });
    if (options.actionLabel) {
      const td = document.createElement("td");
      const button = document.createElement("button");
      button.type = "button";
      button.className = options.actionClass || "secondary-button";
      button.textContent = typeof options.actionLabel === "function" ? options.actionLabel(record) : options.actionLabel;
      button.disabled = options.actionDisabled ? options.actionDisabled(record) : false;
      button.addEventListener("click", () => options.onAction?.(record));
      td.append(button);
      row.append(td);
    }
    tbody.append(row);
  });
  table.append(thead, tbody);
  container.append(table);
}

function metricCard(label, value, detail) {
  const card = document.createElement("div");
  card.className = "metric-card";
  const labelNode = document.createElement("span"); labelNode.className = "metric-label"; labelNode.textContent = label;
  const strong = document.createElement("strong"); strong.textContent = value;
  const detailNode = document.createElement("span"); detailNode.textContent = detail || "";
  card.append(labelNode, strong, detailNode);
  return card;
}

async function loadDashboard() {
  setBusy(elements.refreshDashboardButton, true, "Loading…");
  setStatus(elements.dashboardStatus, "Loading org diagnostics…");
  try {
    const data = await request({ type: "sf:dashboard" });
    elements.dashboardCards.replaceChildren(
      metricCard("Organization", data.org?.Name || "Unknown", data.org ? `${data.org.OrganizationType || ""} · ${data.org.IsSandbox ? "Sandbox" : "Production"}` : "Organization query unavailable"),
      metricCard("Instance", data.org?.InstanceName || data.connection.instanceHost, data.connection.instanceHost),
      metricCard("Apex coverage", `${Number(data.coverage || 0).toFixed(0)}%`, "Org-wide aggregate coverage"),
      metricCard("Failed jobs", String(data.failedJobs?.length || 0), "Recent failed or aborted async jobs")
    );
    const limits = Object.entries(data.limits || {}).map(([name, value]) => ({
      name,
      maximum: value?.Max,
      remaining: value?.Remaining,
      used: Number(value?.Max || 0) - Number(value?.Remaining || 0),
      percent: value?.Max ? Math.round(((value.Max - value.Remaining) / value.Max) * 1000) / 10 : 0
    })).sort((a, b) => b.percent - a.percent);
    renderTable(elements.dashboardLimits, limits, [
      { label: "Limit", key: "name" },
      { label: "Used", key: "used" },
      { label: "Remaining", key: "remaining" },
      { label: "Maximum", key: "maximum" },
      { label: "% used", value: (row) => `${row.percent}%` }
    ], { emptyText: "No limits returned." });
    renderTable(elements.dashboardFailedJobs, data.failedJobs || [], [
      { label: "Class", value: (row) => row.ApexClass?.Name || row.JobType },
      { label: "Type", key: "JobType" },
      { label: "Status", key: "Status" },
      { label: "Errors", key: "NumberOfErrors" },
      { label: "Created", value: (row) => row.CreatedDate ? new Date(row.CreatedDate).toLocaleString() : "" }
    ], { emptyText: "No recent failed or aborted jobs." });
    setStatus(elements.dashboardStatus, `Dashboard refreshed for ${data.connection.instanceHost}.`, "success");
  } catch (error) {
    setStatus(elements.dashboardStatus, error.message, "error");
  } finally {
    setBusy(elements.refreshDashboardButton, false, "Loading…");
  }
}

async function openSalesforcePath(path = "") {
  if (!state.connection) return notice("Connect to Salesforce first.", "warning");
  const url = `https://${state.connection.instanceHost}${path}`;
  await chrome.tabs.create({ url });
}

async function openSourceOrg() {
  const context = state.launchContext || await loadLaunchContext();
  if (context?.tabId) {
    try {
      const tab = await chrome.tabs.get(context.tabId);
      await chrome.tabs.update(tab.id, { active: true });
      if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
      return;
    } catch { /* Fall back to instance host. */ }
  }
  if (state.connection) await chrome.tabs.create({ url: `https://${state.connection.instanceHost}` });
  else notice("The source Salesforce tab is no longer available.", "warning");
}

function renderQueryPlan(result) {
  elements.queryPlanResult.replaceChildren();
  const plans = result?.plans || result?.queryPlans || [];
  if (!plans.length) {
    elements.queryPlanResult.hidden = false;
    elements.queryPlanResult.textContent = JSON.stringify(result, null, 2);
    return;
  }
  plans.forEach((plan, index) => {
    const card = document.createElement("div"); card.className = "query-plan-card";
    const title = document.createElement("strong"); title.textContent = `Plan ${index + 1}: ${plan.leadingOperationType || plan.sobjectType || "Query"}`;
    const detail = document.createElement("span");
    detail.textContent = `Cost: ${plan.relativeCost ?? "—"} · Cardinality: ${plan.cardinality ?? "—"} · Fields: ${(plan.fields || []).join(", ") || "—"}`;
    const notes = document.createElement("pre"); notes.className = "output-box small-box"; notes.textContent = JSON.stringify(plan.notes || plan, null, 2);
    card.append(title, detail, notes);
    elements.queryPlanResult.append(card);
  });
  elements.queryPlanResult.hidden = false;
}

async function loadQueryPlan() {
  const soql = elements.soqlEditor.value.trim();
  if (!soql) return setStatus(elements.queryStatus, "Enter a SOQL SELECT query first.", "error");
  setBusy(elements.queryPlanButton, true, "Loading…");
  setStatus(elements.queryStatus, "Retrieving Salesforce query plan…");
  try {
    const data = await request({ type: "sf:queryPlan", soql });
    renderQueryPlan(data.result);
    setStatus(elements.queryStatus, "Query plan loaded. Lower relative cost is generally preferable.", "success");
  } catch (error) {
    elements.queryPlanResult.hidden = true;
    setStatus(elements.queryStatus, error.message, "error");
  } finally {
    setBusy(elements.queryPlanButton, false, "Loading…");
  }
}

function updateRecordOperationUi() {
  const operation = elements.recordOperation.value;
  const needsId = ["GET", "UPDATE", "DELETE"].includes(operation);
  const needsBody = ["CREATE", "UPDATE", "UPSERT"].includes(operation);
  elements.recordIdGroup.hidden = !needsId;
  elements.recordBodyGroup.hidden = !needsBody;
  elements.externalIdFieldGroup.hidden = operation !== "UPSERT";
  elements.externalIdValueGroup.hidden = operation !== "UPSERT";
  elements.runRecordOperationButton.textContent = `${operation === "GET" ? "Read" : operation[0] + operation.slice(1).toLowerCase()} record`;
}

async function runRecordOperation() {
  const operation = elements.recordOperation.value;
  if (operation === "DELETE" && !window.confirm("Delete this Salesforce record? This action is destructive.")) return;
  setBusy(elements.runRecordOperationButton, true, "Executing…");
  setStatus(elements.recordStatus, `Executing ${operation.toLowerCase()}…`);
  try {
    const data = await request({
      type: "sf:recordRequest",
      operation,
      objectName: elements.recordObjectName.value.trim(),
      recordId: elements.recordId.value.trim(),
      externalIdField: elements.externalIdField.value.trim(),
      externalIdValue: elements.externalIdValue.value,
      body: elements.recordBody.value
    });
    elements.recordResult.textContent = `HTTP ${data.status}\n\n${JSON.stringify(data.body, null, 2)}`;
    setStatus(elements.recordStatus, `${operation} completed with HTTP ${data.status}.`, "success");
  } catch (error) {
    elements.recordResult.textContent = error.message;
    setStatus(elements.recordStatus, error.message, "error");
  } finally {
    setBusy(elements.runRecordOperationButton, false, "Executing…");
  }
}

function recordIdFromUrl(url) {
  const matches = String(url || "").match(/[A-Za-z0-9]{15,18}/g) || [];
  return matches.find((value) => /^[A-Za-z0-9]{15,18}$/.test(value)) || "";
}

async function inspectSourceRecord() {
  const context = state.launchContext || await loadLaunchContext();
  const recordId = recordIdFromUrl(context?.url);
  if (!recordId) return setStatus(elements.recordStatus, "No Salesforce record ID was found in the source-tab URL.", "error");
  setBusy(elements.inspectSourceRecordButton, true, "Inspecting…");
  try {
    const prefix = recordId.slice(0, 3);
    const lookup = await request({
      type: "sf:query",
      soql: `SELECT QualifiedApiName FROM EntityDefinition WHERE KeyPrefix='${prefix}' LIMIT 1`,
      maxRecords: 1,
      options: { tooling: true }
    });
    const objectName = lookup.records?.[0]?.QualifiedApiName;
    if (!objectName) throw new Error(`Could not resolve object type for record prefix ${prefix}.`);
    elements.recordOperation.value = "GET";
    elements.recordObjectName.value = objectName;
    elements.recordId.value = recordId;
    updateRecordOperationUi();
    await runRecordOperation();
  } catch (error) {
    setStatus(elements.recordStatus, error.message, "error");
  } finally {
    setBusy(elements.inspectSourceRecordButton, false, "Inspecting…");
  }
}

function filteredObjects() {
  const term = elements.objectSearch.value.trim().toLowerCase();
  return term ? state.objects.filter((object) => `${object.label} ${object.name}`.toLowerCase().includes(term)) : state.objects;
}

function renderObjectList() {
  const objects = filteredObjects();
  elements.objectCount.textContent = `${objects.length.toLocaleString()} objects`;
  elements.objectList.replaceChildren();
  if (!objects.length) return elements.objectList.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: "No matching objects." }));
  for (const object of objects) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `object-row${state.selectedObject?.name === object.name ? " selected" : ""}`;
    const label = document.createElement("span"); label.textContent = object.label;
    const api = document.createElement("span"); api.className = "object-api-name"; api.textContent = object.name;
    button.append(label, api);
    button.addEventListener("click", () => loadObjectDetails(object.name));
    elements.objectList.append(button);
  }
}

function starterQuery(object) {
  const names = object.fields.map((field) => field.name);
  const selected = [];
  for (const preferred of ["Id", "Name", "CreatedDate", "LastModifiedDate"]) if (names.includes(preferred)) selected.push(preferred);
  for (const field of object.fields) {
    if (selected.length >= 7) break;
    if (!selected.includes(field.name) && !["address", "location", "base64"].includes(field.type)) selected.push(field.name);
  }
  return `SELECT ${selected.join(", ")}\nFROM ${object.name}\nLIMIT 100`;
}

function renderObjectDetails(object) {
  state.selectedObject = object;
  renderObjectList();
  elements.objectDetails.replaceChildren();
  const heading = document.createElement("div"); heading.className = "object-heading";
  const title = document.createElement("div");
  const h = document.createElement("h2"); h.textContent = object.label;
  const api = document.createElement("span"); api.className = "object-api-name"; api.textContent = object.name;
  title.append(h, api);
  const use = document.createElement("button"); use.className = "primary-button"; use.type = "button"; use.textContent = "Use in query";
  use.addEventListener("click", () => { elements.soqlEditor.value = starterQuery(object); switchPanel("queryPanel"); });
  heading.append(title, use);
  const badges = document.createElement("div"); badges.className = "badges";
  for (const [label, active] of [["Queryable", object.queryable], ["Create", object.createable], ["Update", object.updateable], ["Delete", object.deletable], ["Custom", object.custom]]) {
    if (active) { const badge = document.createElement("span"); badge.className = "badge"; badge.textContent = label; badges.append(badge); }
  }
  const table = document.createElement("table"); table.className = "field-table";
  const head = document.createElement("thead"); head.innerHTML = "<tr><th>Field</th><th>Type</th><th>Access / relationship</th></tr>";
  const body = document.createElement("tbody");
  for (const field of object.fields) {
    const row = document.createElement("tr");
    const fieldCell = document.createElement("td"); fieldCell.textContent = field.label;
    const apiLine = document.createElement("span"); apiLine.className = "secondary-line"; apiLine.textContent = field.name; fieldCell.append(apiLine);
    const type = document.createElement("td"); type.textContent = field.type;
    const access = document.createElement("td");
    const details = [];
    if (field.createable) details.push("create"); if (field.updateable) details.push("update"); if (field.filterable) details.push("filter");
    if (field.referenceTo?.length) details.push(`→ ${field.referenceTo.join(", ")}`);
    if (field.externalId) details.push("external ID"); if (field.unique) details.push("unique");
    access.textContent = details.join(" · ") || "—";
    row.append(fieldCell, type, access); body.append(row);
  }
  table.append(head, body);
  elements.objectDetails.append(heading, badges, table);
}

async function loadSchema() {
  setBusy(elements.refreshSchemaButton, true, "Loading…");
  setStatus(elements.objectCount, "Loading Salesforce schema…");
  try {
    const data = await request({ type: "sf:describeGlobal" });
    state.objects = data.objects;
    renderObjectList();
    setStatus(elements.objectCount, `${state.objects.length.toLocaleString()} objects loaded.`, "success");
  } catch (error) {
    setStatus(elements.objectCount, error.message, "error");
  } finally {
    setBusy(elements.refreshSchemaButton, false, "Loading…");
  }
}

async function loadObjectDetails(name) {
  elements.objectDetails.innerHTML = '<div class="empty-state">Loading object details…</div>';
  try {
    const data = await request({ type: "sf:describeObject", objectName: name });
    renderObjectDetails(data.object);
  } catch (error) {
    elements.objectDetails.textContent = error.message;
  }
}


function xmlEscapeLocal(value) {
  return String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function normalizeCustomName(value) {
  let name = String(value || "").trim().replace(/\s+/g, "_").replace(/[^A-Za-z0-9_]/g, "_");
  if (name && !name.endsWith("__c")) name += "__c";
  return name;
}

function collectObjectDefinition(checkOnlyOverride) {
  return {
    label: elements.objectLabel.value.trim(),
    pluralLabel: elements.objectPluralLabel.value.trim(),
    apiName: normalizeCustomName(elements.objectApiName.value),
    nameFieldLabel: elements.objectNameFieldLabel.value.trim(),
    nameFieldType: elements.objectNameFieldType.value,
    displayFormat: elements.objectDisplayFormat.value.trim(),
    sharingModel: elements.objectSharingModel.value,
    deploymentStatus: elements.objectDeploymentStatus.value,
    enableActivities: elements.objectEnableActivities.checked,
    enableReports: elements.objectEnableReports.checked,
    enableSearch: elements.objectEnableSearch.checked,
    enableHistory: elements.objectEnableHistory.checked,
    enableFeeds: elements.objectEnableFeeds.checked,
    checkOnly: checkOnlyOverride ?? elements.objectCheckOnly.checked
  };
}

function collectFieldDefinition(checkOnlyOverride) {
  return {
    objectName: elements.fieldObjectName.value.trim(),
    label: elements.fieldLabel.value.trim(),
    apiName: normalizeCustomName(elements.fieldApiName.value),
    type: elements.fieldType.value,
    length: Number(elements.fieldLength.value),
    precision: Number(elements.fieldPrecision.value),
    scale: Number(elements.fieldScale.value),
    visibleLines: Number(elements.fieldVisibleLines.value),
    referenceTo: elements.fieldReferenceTo.value.trim(),
    relationshipName: elements.fieldRelationshipName.value.trim(),
    relationshipLabel: `${elements.fieldLabel.value.trim()}s`,
    displayFormat: elements.fieldDisplayFormat.value.trim(),
    values: elements.fieldPicklistValues.value,
    description: elements.fieldDescription.value.trim(),
    required: elements.fieldRequired.checked,
    unique: elements.fieldUnique.checked,
    externalId: elements.fieldExternalId.checked,
    checkOnly: checkOnlyOverride ?? elements.fieldCheckOnly.checked
  };
}

function objectPreview(def) {
  const nameField = def.nameFieldType === "AutoNumber"
    ? `  <nameField>\n    <label>${xmlEscapeLocal(def.nameFieldLabel || `${def.label} Number`)}</label>\n    <type>AutoNumber</type>\n    <displayFormat>${xmlEscapeLocal(def.displayFormat || "REC-{0000}")}</displayFormat>\n    <startingNumber>1</startingNumber>\n  </nameField>`
    : `  <nameField>\n    <label>${xmlEscapeLocal(def.nameFieldLabel || `${def.label} Name`)}</label>\n    <type>Text</type>\n  </nameField>`;
  return `package.xml\n-----------\n<Package xmlns="http://soap.sforce.com/2006/04/metadata">\n  <types><members>${xmlEscapeLocal(def.apiName)}</members><name>CustomObject</name></types>\n  <version>${state.connection?.apiVersion || "67.0"}</version>\n</Package>\n\nobjects/${def.apiName}.object\n------------------------------\n<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">\n  <label>${xmlEscapeLocal(def.label)}</label>\n  <pluralLabel>${xmlEscapeLocal(def.pluralLabel)}</pluralLabel>\n${nameField}\n  <deploymentStatus>${def.deploymentStatus}</deploymentStatus>\n  <sharingModel>${def.sharingModel}</sharingModel>\n  <enableActivities>${def.enableActivities}</enableActivities>\n  <enableReports>${def.enableReports}</enableReports>\n  <enableSearch>${def.enableSearch}</enableSearch>\n  <enableHistory>${def.enableHistory}</enableHistory>\n  <enableFeeds>${def.enableFeeds}</enableFeeds>\n</CustomObject>`;
}

function fieldTypePreview(def) {
  const lines = [`    <type>${def.type}</type>`];
  if (["Text", "LongTextArea"].includes(def.type)) lines.push(`    <length>${def.length || 255}</length>`);
  if (["Number", "Currency", "Percent"].includes(def.type)) lines.push(`    <precision>${def.precision || 18}</precision>`, `    <scale>${def.scale || 0}</scale>`);
  if (["Lookup", "MasterDetail"].includes(def.type)) lines.push(`    <referenceTo>${xmlEscapeLocal(def.referenceTo)}</referenceTo>`, `    <relationshipName>${xmlEscapeLocal(def.relationshipName)}</relationshipName>`);
  if (["Picklist", "MultiselectPicklist"].includes(def.type)) lines.push("    <valueSet>…</valueSet>");
  if (def.required) lines.push("    <required>true</required>");
  if (def.unique) lines.push("    <unique>true</unique>");
  if (def.externalId) lines.push("    <externalId>true</externalId>");
  return lines.join("\n");
}

function fieldPreview(def) {
  return `package.xml\n-----------\n<Package xmlns="http://soap.sforce.com/2006/04/metadata">\n  <types><members>${xmlEscapeLocal(def.objectName)}.${xmlEscapeLocal(def.apiName)}</members><name>CustomField</name></types>\n  <version>${state.connection?.apiVersion || "67.0"}</version>\n</Package>\n\nobjects/${def.objectName}.object\n------------------------------\n<CustomObject xmlns="http://soap.sforce.com/2006/04/metadata">\n  <fields>\n    <fullName>${xmlEscapeLocal(def.apiName)}</fullName>\n    <label>${xmlEscapeLocal(def.label)}</label>\n${fieldTypePreview(def)}\n  </fields>\n</CustomObject>`;
}

function updateObjectBuilderUi() {
  elements.objectAutoNumberGroup.hidden = elements.objectNameFieldType.value !== "AutoNumber";
  if (!elements.objectApiName.value.trim() && elements.objectLabel.value.trim()) elements.objectApiName.value = normalizeCustomName(elements.objectLabel.value);
  if (!elements.objectPluralLabel.value.trim() && elements.objectLabel.value.trim()) elements.objectPluralLabel.value = `${elements.objectLabel.value.trim()}s`;
}

function updateFieldBuilderUi() {
  const type = elements.fieldType.value;
  elements.fieldLengthGroup.hidden = !["Text", "LongTextArea"].includes(type);
  elements.fieldPrecisionGroup.hidden = !["Number", "Currency", "Percent"].includes(type);
  elements.fieldScaleGroup.hidden = !["Number", "Currency", "Percent"].includes(type);
  elements.fieldVisibleLinesGroup.hidden = !["LongTextArea", "MultiselectPicklist"].includes(type);
  elements.fieldReferenceGroup.hidden = !["Lookup", "MasterDetail"].includes(type);
  elements.fieldRelationshipGroup.hidden = !["Lookup", "MasterDetail"].includes(type);
  elements.fieldAutoNumberGroup.hidden = type !== "AutoNumber";
  elements.fieldPicklistGroup.hidden = !["Picklist", "MultiselectPicklist"].includes(type);
  if (!elements.fieldApiName.value.trim() && elements.fieldLabel.value.trim()) elements.fieldApiName.value = normalizeCustomName(elements.fieldLabel.value);
}

async function pollDeploymentForBuilder(id, statusElement, attempt = 0) {
  const data = await request({ type: "sf:deployStatus", id });
  const text = `${data.status || "Unknown"}${data.done ? data.success ? " — succeeded" : " — failed" : " — in progress"}`;
  setStatus(statusElement, text, data.done && data.success ? "success" : data.done ? "error" : "");
  if (!data.done && attempt < 100) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    return pollDeploymentForBuilder(id, statusElement, attempt + 1);
  }
  if (data.done && data.success) {
    notice("Metadata deployment completed.");
    state.objects = [];
  }
  return data;
}

async function createCustomObject() {
  const definition = collectObjectDefinition();
  setBusy(elements.createObjectButton, true, definition.checkOnly ? "Validating…" : "Creating…");
  setStatus(elements.createObjectStatus, "Generating and deploying custom-object metadata…");
  elements.metadataPreview.textContent = objectPreview(definition);
  try {
    const data = await request({ type: "sf:createCustomObject", definition });
    setStatus(elements.createObjectStatus, `Deployment ${data.deploymentId} started.`, "success");
    await pollDeploymentForBuilder(data.deploymentId, elements.createObjectStatus);
  } catch (error) {
    setStatus(elements.createObjectStatus, error.message, "error");
  } finally {
    setBusy(elements.createObjectButton, false, "Creating…");
  }
}

async function createCustomField() {
  const definition = collectFieldDefinition();
  setBusy(elements.createFieldButton, true, definition.checkOnly ? "Validating…" : "Creating…");
  setStatus(elements.createFieldStatus, "Generating and deploying custom-field metadata…");
  elements.metadataPreview.textContent = fieldPreview(definition);
  try {
    const data = await request({ type: "sf:createCustomField", definition });
    setStatus(elements.createFieldStatus, `Deployment ${data.deploymentId} started.`, "success");
    await pollDeploymentForBuilder(data.deploymentId, elements.createFieldStatus);
  } catch (error) {
    setStatus(elements.createFieldStatus, error.message, "error");
  } finally {
    setBusy(elements.createFieldButton, false, "Creating…");
  }
}

function filteredCodeItems() {
  const term = elements.codeSearch.value.trim().toLowerCase();
  return term ? state.codeItems.filter((item) => `${item.name} ${item.NamespacePrefix || ""}`.toLowerCase().includes(term)) : state.codeItems;
}

function renderCodeItems() {
  const items = filteredCodeItems();
  elements.codeComponentList.replaceChildren();
  if (!items.length) return elements.codeComponentList.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: "No matching components." }));
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `component-row${state.selectedCodeItem?.id === item.id ? " selected" : ""}`;
    button.textContent = item.name;
    const meta = document.createElement("span"); meta.className = "secondary-line";
    meta.textContent = [item.NamespacePrefix ? `namespace: ${item.NamespacePrefix}` : "local", item.Status, item.ApiVersion ? `v${item.ApiVersion}` : ""].filter(Boolean).join(" · ");
    button.append(meta);
    button.addEventListener("click", () => loadCodeItem(item));
    elements.codeComponentList.append(button);
  }
}

async function loadCodeList() {
  state.codeType = elements.codeTypeSelect.value;
  state.codeItems = [];
  state.selectedCodeItem = null;
  state.codeFiles = [];
  renderCodeFiles();
  setBusy(elements.loadCodeListButton, true, "Loading…");
  setStatus(elements.codeStatus, "Loading metadata…");
  try {
    const data = await request({ type: "sf:listCode", codeType: state.codeType });
    state.codeItems = data.items;
    renderCodeItems();
    setStatus(elements.codeStatus, `${data.items.length.toLocaleString()} ${data.label.toLowerCase()} loaded.${data.readOnly ? " This type is read-only here; use Metadata ZIP deployment to modify it." : ""}`, "success");
  } catch (error) {
    elements.codeComponentList.innerHTML = '<div class="empty-state">Unable to load components.</div>';
    setStatus(elements.codeStatus, error.message, "error");
  } finally {
    setBusy(elements.loadCodeListButton, false, "Loading…");
  }
}

async function loadCodeItem(item) {
  state.selectedCodeItem = item;
  renderCodeItems();
  setStatus(elements.codeStatus, `Loading ${item.name}…`);
  try {
    const data = await request({ type: "sf:getCodeItem", codeType: state.codeType, id: item.id });
    state.codeFiles = data.files.map((file) => ({ ...file, originalSource: file.source, dirty: false }));
    state.activeCodeFileId = state.codeFiles[0]?.id || null;
    renderCodeFiles();
    setStatus(elements.codeStatus, `${item.name}: ${state.codeFiles.length} file${state.codeFiles.length === 1 ? "" : "s"} loaded.`, "success");
    elements.downloadCodeButton.disabled = !state.codeFiles.length;
  } catch (error) {
    state.codeFiles = [];
    renderCodeFiles();
    setStatus(elements.codeStatus, error.message, "error");
  }
}

function activeCodeFile() {
  return state.codeFiles.find((file) => file.id === state.activeCodeFileId) || null;
}

function renderCodeFiles() {
  elements.codeFileTabs.replaceChildren();
  for (const file of state.codeFiles) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `file-tab${file.id === state.activeCodeFileId ? " active" : ""}`;
    button.textContent = `${file.name}${file.dirty ? " •" : ""}`;
    button.addEventListener("click", () => { captureEditorSource(); state.activeCodeFileId = file.id; renderCodeFiles(); });
    elements.codeFileTabs.append(button);
  }
  const file = activeCodeFile();
  elements.activeCodeFile.textContent = file?.path || file?.name || "No file selected";
  elements.codeEditor.disabled = !file;
  elements.codeEditor.value = file?.source || "";
  elements.codeDirtyIndicator.textContent = file?.dirty ? "Unsaved changes" : "";
  elements.saveCodeButton.disabled = !file || !file.editable || !file.dirty;
  elements.revertCodeButton.disabled = !file;
  elements.copyCodeButton.disabled = !file;
  elements.downloadCodeButton.disabled = !state.codeFiles.length;
  elements.analyzeActiveCodeButton.disabled = !file;
}

function captureEditorSource() {
  const file = activeCodeFile();
  if (!file) return;
  file.source = elements.codeEditor.value;
  file.dirty = file.source !== file.originalSource;
}

async function saveActiveCode() {
  captureEditorSource();
  const file = activeCodeFile();
  if (!file || !file.dirty) return setStatus(elements.codeStatus, "No changes to save.");
  setBusy(elements.saveCodeButton, true, "Compiling…");
  setStatus(elements.codeStatus, `Compiling and saving ${file.name}…`);
  try {
    await request({ type: "sf:saveCode", codeType: state.codeType, fileId: file.id, parentId: state.selectedCodeItem?.id, source: file.source });
    file.originalSource = file.source;
    file.dirty = false;
    renderCodeFiles();
    setStatus(elements.codeStatus, `${file.name} saved successfully.`, "success");
    notice(`${file.name} saved to Salesforce.`);
  } catch (error) {
    setStatus(elements.codeStatus, error.message, "error");
  } finally {
    setBusy(elements.saveCodeButton, false, "Compiling…");
  }
}

function revertActiveCode() {
  const file = activeCodeFile();
  if (!file) return;
  file.source = file.originalSource;
  file.dirty = false;
  renderCodeFiles();
}

function downloadCodeZip() {
  if (!state.codeFiles.length || !state.selectedCodeItem) return;
  captureEditorSource();
  const root = `${state.codeType}/${state.selectedCodeItem.name}`;
  const files = state.codeFiles.map((file) => ({ name: `${root}/${file.path || file.name}`, data: file.source }));
  const zip = createZip(files);
  const blob = new Blob([zip], { type: "application/zip" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${state.selectedCodeItem.name}-backup.zip`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function findInLoadedFiles() {
  const term = window.prompt("Search across local Apex classes, triggers, LWC files, and Aura files in this org:");
  elements.codeSearchResults.replaceChildren();
  if (!term) return;
  elements.codeSearchResults.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: "Searching org code…" }));
  try {
    const data = await request({ type: "sf:codeSearch", searchText: term });
    elements.codeSearchResults.replaceChildren();
    if (!data.hits.length) return elements.codeSearchResults.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: "No matches found." }));
    for (const hit of data.hits) {
      const row = document.createElement("div");
      row.className = "search-hit";
      row.textContent = `${hit.type} · ${hit.name}${hit.line ? `:${hit.line}` : ""}  ${hit.text}`;
      elements.codeSearchResults.append(row);
    }
    setStatus(elements.codeStatus, `${data.hits.length} code matches found${data.truncated ? " (capped at 1,000)" : ""}.`, "success");
  } catch (error) {
    elements.codeSearchResults.replaceChildren(Object.assign(document.createElement("div"), { className: "empty-state", textContent: error.message }));
    setStatus(elements.codeStatus, error.message, "error");
  }
}

const CODE_SNIPPETS = {
  api: `@api recordId;`,
  wire: `@wire(getRecords, { recordIds: '$recordIds' })
wiredRecords({ data, error }) {
    if (data) {
        this.records = data;
    } else if (error) {
        this.error = error;
    }
}`,
  toast: `this.dispatchEvent(
    new ShowToastEvent({
        title: 'Success',
        message: 'Operation completed successfully.',
        variant: 'success'
    })
);`,
  navigation: `this[NavigationMixin.Navigate]({
    type: 'standard__recordPage',
    attributes: {
        recordId: this.recordId,
        objectApiName: 'Account',
        actionName: 'view'
    }
});`,
  connected: `connectedCallback() {
    
}`,
  test: `@IsTest
static void testScenario() {
    Test.startTest();
    
    Test.stopTest();
    System.assert(true);
}`,
  trycatch: `try {
    
} catch (Exception error) {
    System.debug(LoggingLevel.ERROR, error.getMessage());
    throw error;
}`
};

function insertCodeSnippet() {
  const key = elements.codeSnippetSelect.value;
  const snippet = CODE_SNIPPETS[key];
  if (!snippet || elements.codeEditor.disabled) return;
  const start = elements.codeEditor.selectionStart;
  const end = elements.codeEditor.selectionEnd;
  const value = elements.codeEditor.value;
  elements.codeEditor.value = `${value.slice(0, start)}${snippet}${value.slice(end)}`;
  elements.codeEditor.focus();
  elements.codeEditor.setSelectionRange(start + snippet.length, start + snippet.length);
  elements.codeEditor.dispatchEvent(new Event("input", { bubbles: true }));
  elements.codeSnippetSelect.value = "";
}


function sourceFindings(source, hint = "") {
  const text = String(source || "");
  const findings = [];
  const add = (severity, title, detail) => findings.push({ severity, title, detail });
  const apexLike = hint.includes("Apex") || /\b(class|trigger|public|private|global)\b/.test(text);
  const jsLike = /\b(import|export|const|let|function)\b/.test(text) || /\.js$/i.test(hint);
  if (/\beval\s*\(/.test(text)) add("error", "Avoid eval()", "Dynamic evaluation is unsafe and is blocked by many extension and Salesforce security policies.");
  if (/['\"](?:00[0-9A-Za-z]{13,16}|01[0-9A-Za-z]{13,16}|a0[0-9A-Za-z]{13,16})['\"]/.test(text)) add("warning", "Hard-coded Salesforce ID", "Use Custom Metadata, Custom Settings, labels, or a query instead of environment-specific record IDs.");
  if (apexLike) {
    if (/\b(class)\s+\w+/i.test(text) && !/\b(with sharing|without sharing|inherited sharing)\b/i.test(text)) add("warning", "Sharing declaration missing", "Declare with sharing, inherited sharing, or without sharing explicitly on Apex classes.");
    if (/for\s*\([^)]*\)\s*\{[\s\S]{0,1200}?\[(?:SELECT|FIND)\b/i.test(text)) add("error", "SOQL inside a loop", "Bulkify the code by collecting IDs and querying once outside the loop.");
    if (/for\s*\([^)]*\)\s*\{[\s\S]{0,1200}?\b(insert|update|delete|undelete|upsert)\b/i.test(text)) add("error", "DML inside a loop", "Collect records and perform one DML statement outside the loop.");
    if (/System\.debug\s*\(/.test(text)) add("info", "System.debug statements found", "Remove or guard verbose debug statements before production deployment.");
    if (/catch\s*\([^)]*\)\s*\{\s*\}/.test(text)) add("warning", "Empty catch block", "Log, rethrow, or handle the exception so failures are observable.");
    if (/trigger\s+\w+[\s\S]{500,}/i.test(text)) add("warning", "Large trigger body", "Keep triggers thin and delegate business logic to a handler/service layer.");
    if (/Database\.(query|executeBatch)\s*\([^)]*\+/.test(text)) add("warning", "Dynamic query concatenation", "Use bind variables and escape untrusted input to reduce injection risk.");
  }
  if (jsLike) {
    if (/document\.(querySelector|getElementById)/.test(text)) add("warning", "Global DOM access", "In LWC, use this.template.querySelector and respect Shadow DOM boundaries.");
    if (/\.then\s*\([^)]*\)(?![\s\S]{0,250}\.catch\s*\()/m.test(text)) add("info", "Promise without nearby catch", "Ensure imperative Apex and fetch calls surface errors to the user.");
    if (/innerHTML\s*=/.test(text)) add("warning", "Direct innerHTML assignment", "Prefer textContent or framework rendering to reduce injection risks.");
    if (/setInterval\s*\(/.test(text) && !/clearInterval\s*\(/.test(text)) add("warning", "Interval cleanup not found", "Clear intervals in disconnectedCallback to prevent background work after component removal.");
  }
  if (!findings.length) add("info", "No common high-risk patterns found", "This lightweight local analyzer is not a substitute for Salesforce Code Analyzer or a full static-analysis pipeline.");
  return findings;
}

function renderFindings(container, findings) {
  container.replaceChildren();
  findings.forEach((finding) => {
    const row = document.createElement("div"); row.className = `analysis-item ${finding.severity}`;
    const title = document.createElement("strong"); title.textContent = `${finding.severity.toUpperCase()}: ${finding.title}`;
    const detail = document.createElement("span"); detail.textContent = finding.detail;
    row.append(title, detail); container.append(row);
  });
  container.hidden = false;
}

function analyzeActiveCode() {
  captureEditorSource();
  const file = activeCodeFile();
  if (!file) return;
  const findings = sourceFindings(file.source, `${state.codeType} ${file.name}`);
  renderFindings(elements.codeAnalysisResult, findings);
  setStatus(elements.codeStatus, `${findings.length} local code-analysis finding${findings.length === 1 ? "" : "s"}.`, "success");
}

function salesforceId18(id15) {
  const value = String(id15 || "").trim();
  if (/^[A-Za-z0-9]{18}$/.test(value)) return value;
  if (!/^[A-Za-z0-9]{15}$/.test(value)) throw new Error("Enter a valid 15-character Salesforce ID.");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
  let suffix = "";
  for (let block = 0; block < 3; block += 1) {
    let flags = 0;
    for (let index = 0; index < 5; index += 1) {
      const char = value[block * 5 + index];
      if (char >= "A" && char <= "Z") flags += 1 << index;
    }
    suffix += alphabet[flags];
  }
  return value + suffix;
}

async function initializeTheme() {
  const stored = await chrome.storage.local.get({ toolkitTheme: "system" });
  const theme = stored.toolkitTheme;
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  elements.themeButton.textContent = theme === "dark" ? "Light" : "Dark";
}

async function toggleTheme() {
  const current = document.documentElement.dataset.theme;
  const next = current === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  elements.themeButton.textContent = next === "dark" ? "Light" : "Dark";
  await chrome.storage.local.set({ toolkitTheme: next });
}

function newCodeTemplate(type, name, objectName) {
  const n = name || "MyComponent";
  if (type === "ApexClass") return `public with sharing class ${n} {\n    \n}`;
  if (type === "ApexTrigger") return `trigger ${n} on ${objectName || "Account"} (before insert, before update) {\n    \n}`;
  if (type === "ApexPage") return `<apex:page>\n    \n</apex:page>`;
  if (type === "ApexComponent") return `<apex:component>\n    \n</apex:component>`;
  if (type === "LightningComponentBundle") return `A starter LWC bundle will be generated with HTML, JavaScript, and js-meta.xml files.`;
  if (type === "AuraDefinitionBundle") return `A starter Aura bundle will be generated with component, controller, helper, and metadata files.`;
  if (type === "LightningMessageChannel") return `A public Lightning Message Channel metadata file will be generated.`;
  return "";
}

function updateNewCodeDialogTemplate() {
  const type = elements.newCodeType.value;
  elements.newTriggerObjectGroup.hidden = type !== "ApexTrigger";
  elements.newCodeSource.value = newCodeTemplate(type, elements.newCodeName.value.trim(), elements.newTriggerObject.value.trim());
  elements.newCodeSource.readOnly = ["LightningComponentBundle", "AuraDefinitionBundle", "LightningMessageChannel"].includes(type);
}

async function createCodeComponent() {
  setBusy(elements.createCodeButton, true, "Creating…");
  setStatus(elements.newCodeStatus, "Creating and compiling component…");
  try {
    const data = await request({
      type: "sf:createCode",
      codeType: elements.newCodeType.value,
      name: elements.newCodeName.value.trim(),
      source: elements.newCodeSource.value,
      tableEnumOrId: elements.newTriggerObject.value.trim()
    });
    if (data.deploymentId) {
      setStatus(elements.newCodeStatus, `Metadata deployment ${data.deploymentId} started.`);
      const result = await pollDeploymentForBuilder(data.deploymentId, elements.newCodeStatus);
      if (!result.success) return;
    } else setStatus(elements.newCodeStatus, "Component created successfully.", "success");
    elements.codeTypeSelect.value = elements.newCodeType.value;
    setTimeout(() => elements.newCodeDialog.close(), 450);
    await loadCodeList();
  } catch (error) {
    setStatus(elements.newCodeStatus, error.message, "error");
  } finally {
    setBusy(elements.createCodeButton, false, "Creating…");
  }
}

async function executeAnonymous() {
  setBusy(elements.executeAnonymousButton, true, "Executing…");
  elements.anonymousResult.textContent = "Executing Apex…";
  try {
    const data = await request({ type: "sf:executeAnonymous", apexBody: elements.anonymousApexEditor.value });
    elements.anonymousResult.textContent = JSON.stringify(data.result, null, 2);
    if (data.result.success) notice("Anonymous Apex executed successfully.");
  } catch (error) {
    elements.anonymousResult.textContent = error.message;
  } finally {
    setBusy(elements.executeAnonymousButton, false, "Executing…");
  }
}

function filteredTestClasses() {
  const term = elements.testClassSearch.value.trim().toLowerCase();
  return term ? state.testClasses.filter((item) => item.name.toLowerCase().includes(term)) : state.testClasses;
}

function renderTestClasses() {
  const selected = new Set([...elements.testClassList.querySelectorAll("input:checked")].map((input) => input.value));
  elements.testClassList.replaceChildren();
  const classes = filteredTestClasses();
  if (!classes.length) return elements.testClassList.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: "No classes match." }));
  for (const item of classes) {
    const label = document.createElement("label"); label.className = "checkbox-row";
    const input = document.createElement("input"); input.type = "checkbox"; input.value = item.id; input.checked = selected.has(item.id);
    input.addEventListener("change", () => { elements.runTestsButton.disabled = !elements.testClassList.querySelector("input:checked"); });
    const text = document.createElement("span"); text.textContent = item.name;
    label.append(input, text); elements.testClassList.append(label);
  }
  elements.runTestsButton.disabled = !elements.testClassList.querySelector("input:checked");
}

async function loadTestClasses() {
  setBusy(elements.loadTestClassesButton, true, "Loading…");
  try {
    const data = await request({ type: "sf:listApexClasses" });
    state.testClasses = data.classes.filter((item) => !item.managed);
    renderTestClasses();
    setStatus(elements.testStatus, `${state.testClasses.length} local Apex classes loaded. Select test classes to run.`, "success");
  } catch (error) {
    setStatus(elements.testStatus, error.message, "error");
  } finally {
    setBusy(elements.loadTestClassesButton, false, "Loading…");
  }
}

function renderGenericTable(container, rows, columns) {
  container.replaceChildren();
  if (!rows?.length) return container.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: "No records." }));
  const table = document.createElement("table");
  const head = document.createElement("thead"); const hr = document.createElement("tr");
  for (const column of columns) { const th = document.createElement("th"); th.textContent = column.label || column.key; hr.append(th); }
  head.append(hr);
  const body = document.createElement("tbody");
  for (const row of rows) {
    const tr = document.createElement("tr");
    for (const column of columns) { const td = document.createElement("td"); const value = column.get ? column.get(row) : row[column.key]; td.textContent = value === null || value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value); td.title = td.textContent; tr.append(td); }
    body.append(tr);
  }
  table.append(head, body); container.append(table);
}

async function runTests() {
  const classIds = [...elements.testClassList.querySelectorAll("input:checked")].map((input) => input.value);
  setBusy(elements.runTestsButton, true, "Starting…");
  try {
    const data = await request({ type: "sf:runApexTests", classIds });
    state.testJobId = data.jobId;
    elements.refreshTestStatusButton.disabled = false;
    setStatus(elements.testStatus, `Test job ${data.jobId} started.`, "success");
    await refreshTestStatus(true);
  } catch (error) {
    setStatus(elements.testStatus, error.message, "error");
  } finally {
    setBusy(elements.runTestsButton, false, "Starting…");
  }
}

async function refreshTestStatus(autoPoll = false, attempt = 0) {
  if (!state.testJobId) return;
  setBusy(elements.refreshTestStatusButton, true, "Refreshing…");
  try {
    const data = await request({ type: "sf:getApexTestStatus", jobId: state.testJobId });
    const failures = data.results.filter((item) => item.Outcome !== "Pass").length;
    setStatus(elements.testStatus, `${data.results.length} test methods reported; ${failures} failures.${data.done ? " Job complete." : " Job still running."}`, data.done && !failures ? "success" : failures ? "error" : "");
    renderGenericTable(elements.testResults, data.results, [
      { label: "Class", get: (row) => row.ApexClass?.Name }, { key: "MethodName", label: "Method" }, { key: "Outcome" }, { key: "RunTime", label: "ms" }, { key: "Message" }, { key: "StackTrace" }
    ]);
    if (autoPoll && !data.done && attempt < 40) setTimeout(() => refreshTestStatus(true, attempt + 1), 2500);
  } catch (error) {
    setStatus(elements.testStatus, error.message, "error");
  } finally {
    setBusy(elements.refreshTestStatusButton, false, "Refreshing…");
  }
}

async function loadOrgCoverage() {
  setBusy(elements.loadOrgCoverageButton, true, "Loading…");
  try {
    const data = await request({ type: "sf:orgCoverage" });
    const percent = Math.max(0, Math.min(Number(data.percentCovered || 0), 100));
    elements.orgCoverageGauge.style.background = `conic-gradient(var(--primary) ${percent * 3.6}deg, var(--surface-muted) ${percent * 3.6}deg)`;
    elements.orgCoverageGauge.querySelector("strong").textContent = `${percent.toFixed(0)}%`;
    elements.orgCoverageGauge.querySelector("span").textContent = percent >= 75 ? "Meets deployment threshold" : "Below 75% deployment threshold";
  } catch (error) {
    elements.orgCoverageGauge.querySelector("strong").textContent = "Error";
    elements.orgCoverageGauge.querySelector("span").textContent = error.message;
  } finally {
    setBusy(elements.loadOrgCoverageButton, false, "Loading…");
  }
}

async function loadDebugLogs({ silent = false } = {}) {
  if (!silent) setBusy(elements.refreshLogsButton, true, "Loading…");
  if (!silent) setStatus(elements.debugStatus, "Loading Apex logs…");
  try {
    const data = await request({
      type: "sf:listDebugLogs",
      filters: {
        search: elements.debugLogSearch.value.trim(),
        status: elements.debugLogStatus.value,
        limit: Number(elements.debugLogLimit.value)
      }
    });
    state.debugLogs = data.logs;
    renderDebugLogs();
    if (!silent) setStatus(elements.debugStatus, `${data.logs.length} recent logs loaded.`, "success");
  } catch (error) {
    if (!silent) setStatus(elements.debugStatus, error.message, "error");
  } finally {
    if (!silent) setBusy(elements.refreshLogsButton, false, "Loading…");
  }
}

function renderDebugLogs() {
  elements.debugLogList.replaceChildren();
  if (!state.debugLogs.length) return elements.debugLogList.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: "No debug logs." }));
  for (const log of state.debugLogs) {
    const button = document.createElement("button"); button.type = "button";
    button.className = `log-row${state.selectedLog?.Id === log.Id ? " selected" : ""}`;
    const title = document.createElement("strong"); title.textContent = `${log.Operation || "Apex"} · ${log.Status || ""}`;
    const meta = document.createElement("span"); meta.className = "secondary-line";
    meta.textContent = `${new Date(log.StartTime).toLocaleString()} · ${(Number(log.LogLength || 0) / 1024).toFixed(1)} KB · ${log.DurationMilliseconds || 0} ms · ${log.LogUser?.Name || ""}`;
    button.append(title, meta); button.addEventListener("click", () => loadDebugLog(log)); elements.debugLogList.append(button);
  }
}

function renderDebugAnalysis() {
  const analysis = state.debugAnalysis;
  if (!analysis) return;
  const stats = analysis.stats;
  elements.debugMetricCards.replaceChildren(
    metricCard("Exceptions", String(stats.exceptions), stats.exceptions ? "Review errors tab" : "No exceptions parsed"),
    metricCard("SOQL", String(stats.soql), `${stats.soqlRows} rows returned`),
    metricCard("DML", String(stats.dml), `${stats.dmlRows} rows affected`),
    metricCard("Callouts", String(stats.callouts), `${stats.methods} method entries`),
    metricCard("Governor hotspots", String(analysis.hotspots.length), analysis.hotspots[0] ? `${analysis.hotspots[0].name}: ${analysis.hotspots[0].percent}%` : "No parsed limit above 50%")
  );
  renderTable(elements.debugLimitsTable, analysis.limits, [
    { label: "Governor limit", key: "name" }, { label: "Used", key: "used" }, { label: "Maximum", key: "maximum" }, { label: "% used", value: (row) => `${row.percent}%` }
  ], { emptyText: "No cumulative governor limits were found in this log." });
  const operations = [
    ...analysis.queries.map((row) => ({ kind: "SOQL", operation: row.query, rows: row.rows, line: row.sourceLine })),
    ...analysis.dml.map((row) => ({ kind: "DML", operation: `${row.operation || ""} ${row.type || ""}`.trim(), rows: row.rows, line: row.sourceLine }))
  ];
  renderTable(elements.debugQueriesTable, operations, [
    { label: "Type", key: "kind" }, { label: "Operation", key: "operation" }, { label: "Rows", key: "rows" }, { label: "Log line", key: "line" }
  ], { emptyText: "No SOQL or DML operations were parsed." });
  elements.debugErrorsList.replaceChildren();
  const errors = analysis.exceptions.length ? analysis.exceptions : [{ type: "No exceptions", message: "This log contains no EXCEPTION_THROWN or FATAL_ERROR events.", sourceLine: "" }];
  errors.forEach((error) => {
    const row = document.createElement("div"); row.className = `analysis-item ${analysis.exceptions.length ? "error" : "info"}`;
    const title = document.createElement("strong"); title.textContent = error.type;
    const detail = document.createElement("span"); detail.textContent = `${error.message}${error.sourceLine ? `\nLog line ${error.sourceLine}` : ""}`;
    row.append(title, detail); elements.debugErrorsList.append(row);
  });
}

async function loadDebugLog(log) {
  state.selectedLog = log;
  renderDebugLogs();
  setStatus(elements.debugStatus, "Downloading and parsing debug log…");
  try {
    const data = await request({ type: "sf:getDebugLogBody", logId: log.Id });
    state.rawDebugLog = data.body;
    const parsed = parseDebugLog(data.body);
    state.debugEvents = parsed.events;
    state.debugAnalysis = analyzeDebugLog(data.body, parsed);
    state.activeDebugEventIndex = 0;
    elements.rawDebugLog.textContent = data.body;
    renderDebugAnalysis();
    applyDebugFilter();
    elements.downloadLogButton.disabled = false;
    elements.deleteLogButton.disabled = false;
    elements.copyDebugSummaryButton.disabled = false;
    setStatus(elements.debugStatus, `${parsed.eventCount.toLocaleString()} events parsed from ${parsed.lineCount.toLocaleString()} log lines.`, "success");
  } catch (error) {
    setStatus(elements.debugStatus, error.message, "error");
  }
}

function debugFilterMatches(event, filter) {
  if (filter === "all") return true;
  if (filter === "important") return event.important;
  if (filter === "SOQL") return event.type.startsWith("SOQL_");
  if (filter === "DML") return event.type.startsWith("DML_");
  if (filter === "CALLOUT") return event.type.startsWith("CALLOUT_");
  if (filter === "EXCEPTION") return event.type.includes("EXCEPTION") || event.type === "FATAL_ERROR";
  return event.type === filter;
}

function applyDebugFilter() {
  const filter = elements.debugEventFilter.value;
  const term = elements.debugEventSearch.value.trim().toLowerCase();
  state.filteredDebugEvents = state.debugEvents.filter((event) => {
    if (!debugFilterMatches(event, filter)) return false;
    if (!term) return true;
    return `${event.type} ${event.raw} ${eventSummary(event)}`.toLowerCase().includes(term);
  });
  state.activeDebugEventIndex = state.filteredDebugEvents.length ? Math.min(Math.max(state.activeDebugEventIndex, 0), state.filteredDebugEvents.length - 1) : -1;
  renderDebugTimeline();
  renderActiveDebugEvent();
}

function renderDebugTimeline() {
  elements.debugTimeline.replaceChildren();
  if (!state.filteredDebugEvents.length) return elements.debugTimeline.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: "No events match this filter." }));
  const fragment = document.createDocumentFragment();
  state.filteredDebugEvents.slice(0, 10000).forEach((event, index) => {
    const button = document.createElement("button"); button.type = "button"; button.className = `timeline-event${index === state.activeDebugEventIndex ? " active" : ""}`;
    const type = document.createElement("span"); type.className = "timeline-type"; type.textContent = `${event.timestamp} ${event.type}`;
    const message = document.createElement("span"); message.className = "timeline-message"; message.textContent = eventSummary(event);
    button.style.paddingLeft = `${7 + Math.min(event.depth, 10) * 7}px`;
    button.append(type, message); button.addEventListener("click", () => { state.activeDebugEventIndex = index; renderActiveDebugEvent(); renderDebugTimeline(); });
    fragment.append(button);
  });
  elements.debugTimeline.append(fragment);
}

function variablesAtEvent(event) {
  const variables = {};
  if (!event) return variables;
  for (const candidate of state.debugEvents) {
    if (candidate.index > event.index) break;
    if (candidate.type === "VARIABLE_ASSIGNMENT" && candidate.payload?.variable) variables[candidate.payload.variable] = candidate.payload.value;
  }
  return variables;
}

function renderActiveDebugEvent() {
  const event = state.filteredDebugEvents[state.activeDebugEventIndex];
  elements.previousDebugEvent.disabled = state.activeDebugEventIndex <= 0;
  elements.nextDebugEvent.disabled = state.activeDebugEventIndex < 0 || state.activeDebugEventIndex >= state.filteredDebugEvents.length - 1;
  if (!event) {
    elements.debugEventSummary.textContent = "No event selected.";
    elements.debugVariables.textContent = "No variables at this event.";
    return;
  }
  elements.debugEventSummary.textContent = `Event ${state.activeDebugEventIndex + 1} of ${state.filteredDebugEvents.length}\nLog line ${event.sourceLine} · ${event.timestamp} (${event.nanos}) | ${event.type}\n${eventSummary(event)}`;
  elements.debugVariables.textContent = JSON.stringify(variablesAtEvent(event), null, 2);
  const active = elements.debugTimeline.querySelector(".timeline-event.active");
  active?.scrollIntoView({ block: "nearest" });
}

function debugSummaryText() {
  if (!state.selectedLog || !state.debugAnalysis) return "";
  const a = state.debugAnalysis;
  return [
    `Salesforce Apex Log: ${state.selectedLog.Id}`,
    `Operation: ${state.selectedLog.Operation || ""}`,
    `Status: ${state.selectedLog.Status || ""}`,
    `Started: ${state.selectedLog.StartTime || ""}`,
    `Exceptions: ${a.stats.exceptions}`,
    `SOQL: ${a.stats.soql} queries / ${a.stats.soqlRows} rows`,
    `DML: ${a.stats.dml} statements / ${a.stats.dmlRows} rows`,
    `Callouts: ${a.stats.callouts}`,
    `Governor hotspots: ${a.hotspots.map((item) => `${item.name} ${item.percent}%`).join(", ") || "None parsed"}`,
    ...a.exceptions.map((item) => `${item.type}: ${item.message}`)
  ].join("\n");
}

async function deleteCurrentLog() {
  if (!state.selectedLog || !window.confirm("Delete this Apex debug log from Salesforce?")) return;
  setBusy(elements.deleteLogButton, true, "Deleting…");
  try {
    await request({ type: "sf:deleteDebugLog", logId: state.selectedLog.Id });
    state.debugLogs = state.debugLogs.filter((log) => log.Id !== state.selectedLog.Id);
    state.selectedLog = null;
    state.rawDebugLog = "";
    state.debugEvents = [];
    state.debugAnalysis = null;
    renderDebugLogs();
    elements.rawDebugLog.textContent = "No log loaded.";
    elements.debugTimeline.innerHTML = '<div class="empty-state">Select a debug log.</div>';
    elements.deleteLogButton.disabled = true;
    elements.downloadLogButton.disabled = true;
    elements.copyDebugSummaryButton.disabled = true;
    notice("Debug log deleted.");
  } catch (error) {
    setStatus(elements.debugStatus, error.message, "error");
  } finally {
    setBusy(elements.deleteLogButton, false, "Deleting…");
  }
}

function binaryDownload(filename, bytes, mime = "application/octet-stream") {
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = filename; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function downloadFilteredLogsZip() {
  if (!state.debugLogs.length) return notice("No filtered logs are available.", "warning");
  const count = Math.min(state.debugLogs.length, 100);
  if (!window.confirm(`Download the first ${count} filtered logs as a ZIP?`)) return;
  setBusy(elements.downloadLogsZipButton, true, "Preparing…");
  try {
    const data = await request({ type: "sf:getDebugLogBodies", logIds: state.debugLogs.slice(0, count).map((log) => log.Id) });
    const files = data.logs.map((log) => ({ name: `${log.id}.${log.error ? "error.txt" : "log"}`, data: log.error || log.body }));
    binaryDownload(`Salesforce-Apex-Logs-${new Date().toISOString().replace(/[:.]/g, "-")}.zip`, createZip(files), "application/zip");
  } catch (error) {
    setStatus(elements.debugStatus, error.message, "error");
  } finally {
    setBusy(elements.downloadLogsZipButton, false, "Preparing…");
  }
}

function toggleDebugAutoRefresh() {
  if (state.debugAutoRefreshTimer) {
    clearInterval(state.debugAutoRefreshTimer);
    state.debugAutoRefreshTimer = null;
  }
  if (elements.autoRefreshLogs.checked) {
    state.debugAutoRefreshTimer = setInterval(() => loadDebugLogs({ silent: true }), 5000);
    notice("Live log tail enabled. Logs refresh every 5 seconds.");
  }
}

async function enableTrace() {
  setBusy(elements.enableTraceButton, true, "Enabling…");
  try {
    const data = await request({
      type: "sf:enableTraceFlag",
      minutes: Number(elements.traceMinutes.value),
      levels: { apexCode: elements.traceApexLevel.value, database: elements.traceDatabaseLevel.value }
    });
    setStatus(elements.debugStatus, `Trace flag enabled until ${new Date(data.expirationDate).toLocaleString()}. Reproduce the issue, then refresh logs.`, "success");
    notice("Apex trace flag enabled.");
  } catch (error) {
    setStatus(elements.debugStatus, error.message, "error");
  } finally {
    setBusy(elements.enableTraceButton, false, "Enabling…");
  }
}

function switchDebugSubview(viewId) {
  document.querySelectorAll(".debug-subtab").forEach((button) => button.classList.toggle("active", button.dataset.debugView === viewId));
  document.querySelectorAll(".debug-subview").forEach((view) => view.classList.toggle("active", view.id === viewId));
}

async function loadJobs() {
  setBusy(elements.refreshJobsButton, true, "Loading…");
  setStatus(elements.jobsStatus, "Loading Apex jobs…");
  try {
    const data = await request({ type: "sf:listJobs" });
    state.jobs = data;
    renderTable(elements.asyncJobsTable, data.asyncJobs, [
      { label: "Class", value: (row) => row.ApexClass?.Name || row.MethodName || "" },
      { label: "Type", key: "JobType" }, { label: "Status", key: "Status" },
      { label: "Progress", value: (row) => `${row.JobItemsProcessed || 0}/${row.TotalJobItems || 0}` },
      { label: "Errors", key: "NumberOfErrors" }, { label: "Created", value: (row) => row.CreatedDate ? new Date(row.CreatedDate).toLocaleString() : "" }
    ], {
      actionLabel: "Abort",
      actionClass: "danger-button",
      actionDisabled: (row) => ["Completed", "Failed", "Aborted"].includes(row.Status),
      onAction: abortSelectedJob,
      emptyText: "No async Apex jobs."
    });
    renderTable(elements.scheduledJobsTable, data.scheduledJobs, [
      { label: "Name", value: (row) => row.CronJobDetail?.Name || "" }, { label: "State", key: "State" }, { label: "Next fire", value: (row) => row.NextFireTime ? new Date(row.NextFireTime).toLocaleString() : "" }, { label: "Expression", key: "CronExpression" }, { label: "Triggered", key: "TimesTriggered" }
    ], { actionLabel: "Abort", actionClass: "danger-button", onAction: abortSelectedJob, emptyText: "No scheduled jobs." });
    renderTable(elements.flexQueueTable, data.flexQueue, [
      { label: "Class", value: (row) => row.ApexClass?.Name || "" }, { label: "Type", key: "JobType" }, { label: "Status", key: "Status" }, { label: "Position", key: "Position" }, { label: "Created", value: (row) => row.CreatedDate ? new Date(row.CreatedDate).toLocaleString() : "" }
    ], { emptyText: "No flex queue entries." });
    setStatus(elements.jobsStatus, `${data.asyncJobs.length} async jobs, ${data.scheduledJobs.length} scheduled jobs, ${data.flexQueue.length} flex queue entries.`, "success");
  } catch (error) {
    setStatus(elements.jobsStatus, error.message, "error");
  } finally {
    setBusy(elements.refreshJobsButton, false, "Loading…");
  }
}

async function abortSelectedJob(job) {
  if (!window.confirm(`Abort Salesforce job ${job.Id}?`)) return;
  try {
    await request({ type: "sf:abortJob", jobId: job.Id });
    notice("Abort request submitted.");
    await loadJobs();
  } catch (error) {
    setStatus(elements.jobsStatus, error.message, "error");
  }
}

function switchJobsSubview(viewId) {
  document.querySelectorAll(".jobs-subtab").forEach((button) => button.classList.toggle("active", button.dataset.jobsView === viewId));
  document.querySelectorAll(".jobs-subview").forEach((view) => view.classList.toggle("active", view.id === viewId));
}

async function runAccessReport() {
  const objectName = elements.accessObjectName.value.trim();
  setBusy(elements.runAccessReportButton, true, "Analyzing…");
  setStatus(elements.accessStatus, "Aggregating profile and permission-set access…");
  try {
    const data = await request({ type: "sf:accessReport", objectName });
    const p = data.objectPermissions || {};
    elements.accessSummary.replaceChildren(
      metricCard("Create", p.create ? "Allowed" : "No", objectName),
      metricCard("Read", p.read ? "Allowed" : "No", objectName),
      metricCard("Edit", p.edit ? "Allowed" : "No", objectName),
      metricCard("Delete", p.delete ? "Allowed" : "No", objectName),
      metricCard("View All", p.viewAll ? "Allowed" : "No", objectName),
      metricCard("Modify All", p.modifyAll ? "Allowed" : "No", objectName)
    );
    elements.accessSourceBadges.replaceChildren();
    data.sources.forEach((source) => {
      const badge = document.createElement("span"); badge.className = "badge"; badge.textContent = source.label || source.name || source.id;
      elements.accessSourceBadges.append(badge);
    });
    elements.accessSources.hidden = false;
    renderTable(elements.fieldAccessTable, data.fields, [
      { label: "Field", key: "field" }, { label: "Read", value: (row) => row.read ? "Yes" : "No" }, { label: "Edit", value: (row) => row.edit ? "Yes" : "No" }, { label: "Granting sources", value: (row) => row.sources.filter((source) => source.read || source.edit).length }
    ], { emptyText: "No field permissions were returned. The user may rely on implicit access or you may lack setup-object visibility." });
    setStatus(elements.accessStatus, `Access report loaded from ${data.sources.length} permission source${data.sources.length === 1 ? "" : "s"}.`, "success");
  } catch (error) {
    setStatus(elements.accessStatus, error.message, "error");
  } finally {
    setBusy(elements.runAccessReportButton, false, "Analyzing…");
  }
}

async function runRest() {
  setBusy(elements.runRestButton, true, "Sending…");
  elements.restResult.textContent = "Sending request…";
  try {
    const data = await request({ type: "sf:restRequest", method: elements.restMethod.value, path: elements.restPath.value.trim(), body: elements.restBody.value });
    elements.restResult.textContent = `HTTP ${data.status}\n\n${typeof data.body === "string" ? data.body : JSON.stringify(data.body, null, 2)}`;
  } catch (error) {
    elements.restResult.textContent = error.message;
  } finally {
    setBusy(elements.runRestButton, false, "Sending…");
  }
}

async function runGraphql() {
  setBusy(elements.runGraphqlButton, true, "Running…");
  elements.graphqlResult.textContent = "Running GraphQL…";
  try {
    let variables = {};
    if (elements.graphqlVariables.value.trim()) variables = JSON.parse(elements.graphqlVariables.value);
    const data = await request({ type: "sf:graphql", query: elements.graphqlEditor.value, variables });
    elements.graphqlResult.textContent = JSON.stringify(data.result, null, 2);
  } catch (error) {
    elements.graphqlResult.textContent = error.message;
  } finally {
    setBusy(elements.runGraphqlButton, false, "Running…");
  }
}

async function startDeployment() {
  const file = elements.deployZipFile.files[0];
  if (!file) return setStatus(elements.deployStatus, "Choose a metadata ZIP file.", "error");
  setBusy(elements.startDeployButton, true, "Uploading…");
  setStatus(elements.deployStatus, `Reading ${file.name}…`);
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const zipBase64 = bytesToBase64(bytes);
    const runTests = elements.deployRunTests.value.split(",").map((name) => name.trim()).filter(Boolean);
    const data = await request({
      type: "sf:deployZip",
      zipBase64,
      checkOnly: elements.deployCheckOnly.checked,
      rollbackOnError: elements.deployRollback.checked,
      testLevel: elements.deployTestLevel.value,
      runTests
    });
    state.deployId = data.id;
    elements.refreshDeployButton.disabled = false;
    setStatus(elements.deployStatus, `Deployment ${data.id} started.`, "success");
    await refreshDeployment(true);
  } catch (error) {
    setStatus(elements.deployStatus, error.message, "error");
    elements.deployResult.textContent = error.message;
  } finally {
    setBusy(elements.startDeployButton, false, "Uploading…");
  }
}

async function refreshDeployment(autoPoll = false, attempt = 0) {
  if (!state.deployId) return;
  setBusy(elements.refreshDeployButton, true, "Refreshing…");
  try {
    const data = await request({ type: "sf:deployStatus", id: state.deployId });
    setStatus(elements.deployStatus, `${data.status || "Unknown"}${data.done ? data.success ? " — succeeded" : " — failed" : " — in progress"}`, data.done && data.success ? "success" : data.done ? "error" : "");
    elements.deployResult.textContent = JSON.stringify({ id: data.id, status: data.status, done: data.done, success: data.success, componentErrors: data.numberComponentErrors, testErrors: data.numberTestErrors, errorMessage: data.errorMessage }, null, 2);
    if (autoPoll && !data.done && attempt < 80) setTimeout(() => refreshDeployment(true, attempt + 1), 3000);
  } catch (error) {
    setStatus(elements.deployStatus, error.message, "error");
  } finally {
    setBusy(elements.refreshDeployButton, false, "Refreshing…");
  }
}

function renderDiff() {
  const rows = lineDiff(elements.diffLeft.value, elements.diffRight.value);
  elements.diffResult.replaceChildren();
  for (const row of rows) {
    const div = document.createElement("div"); div.className = `diff-row${row.changed ? " changed" : ""}`;
    const number = document.createElement("span"); number.textContent = row.line;
    const left = document.createElement("span"); left.textContent = row.left;
    const right = document.createElement("span"); right.textContent = row.right;
    div.append(number, left, right); elements.diffResult.append(div);
  }
}

function renderHistory(history) {
  elements.historyList.replaceChildren();
  if (!history.length) return elements.historyList.append(Object.assign(document.createElement("div"), { className: "empty-state", textContent: "No saved queries." }));
  for (const item of history) {
    const card = document.createElement("div"); card.className = "history-item";
    const code = document.createElement("pre"); code.textContent = item.soql;
    const meta = document.createElement("div"); meta.className = "history-meta";
    const host = document.createElement("span"); host.textContent = item.host || "";
    const time = document.createElement("span"); time.textContent = new Date(item.timestamp).toLocaleString();
    meta.append(host, time);
    const actions = document.createElement("div"); actions.className = "history-actions";
    const use = document.createElement("button"); use.className = "primary-button"; use.textContent = "Use"; use.type = "button";
    use.addEventListener("click", () => { elements.soqlEditor.value = item.soql; switchPanel("queryPanel"); });
    const copy = document.createElement("button"); copy.className = "secondary-button"; copy.textContent = "Copy"; copy.type = "button";
    copy.addEventListener("click", async () => { if (await copyText(item.soql)) notice("Query copied."); else notice("Unable to copy the query.", "error"); });
    actions.append(use, copy); card.append(code, meta, actions); elements.historyList.append(card);
  }
}

async function loadHistory() {
  const stored = await chrome.storage.local.get({ queryHistory: [] });
  renderHistory(stored.queryHistory);
}

function installEvents() {
  document.querySelectorAll(".tab").forEach((tab) => tab.addEventListener("click", () => switchPanel(tab.dataset.panel)));
  document.querySelectorAll(".quick-link").forEach((button) => button.addEventListener("click", () => openSalesforcePath(button.dataset.sfPath)));
  elements.themeButton.addEventListener("click", toggleTheme);
  elements.sourceOrgButton.addEventListener("click", openSourceOrg);
  elements.connectionButton.addEventListener("click", async () => { await prefillManualInstance(); elements.connectionDialog.showModal(); });
  elements.connectionDialog.addEventListener("close", clearVisibleSession);
  elements.autoConnectButton.addEventListener("click", autoConnect);
  elements.manualConnectButton.addEventListener("click", manualConnect);
  elements.disconnectButton.addEventListener("click", disconnectConnection);
  elements.copySessionButton.addEventListener("click", copyCurrentSession);
  elements.copyVisibleSessionButton.addEventListener("click", copyVisibleSession);
  elements.selectVisibleSessionButton.addEventListener("click", () => {
    if (!elements.currentSessionIdOutput.value) return;
    selectTextField(elements.currentSessionIdOutput);
    setStatus(elements.connectionDialogStatus, "The complete Session ID is selected and ready to copy.", "success");
    scheduleVisibleSessionClear();
  });
  elements.clearVisibleSessionButton.addEventListener("click", () => {
    clearVisibleSession();
    setStatus(elements.connectionDialogStatus, "Displayed Session ID cleared.", "success");
  });
  elements.refreshDashboardButton.addEventListener("click", loadDashboard);

  elements.runQueryButton.addEventListener("click", runQuery);
  elements.queryPlanButton.addEventListener("click", loadQueryPlan);
  elements.formatQueryButton.addEventListener("click", () => { elements.soqlEditor.value = formatSoql(elements.soqlEditor.value); });
  elements.clearQueryButton.addEventListener("click", () => { elements.soqlEditor.value = ""; elements.queryPlanResult.hidden = true; });
  elements.exportCsvButton.addEventListener("click", exportCsv);

  elements.recordOperation.addEventListener("change", updateRecordOperationUi);
  elements.runRecordOperationButton.addEventListener("click", runRecordOperation);
  elements.inspectSourceRecordButton.addEventListener("click", inspectSourceRecord);
  elements.formatRecordJsonButton.addEventListener("click", () => { try { elements.recordBody.value = JSON.stringify(JSON.parse(elements.recordBody.value), null, 2); } catch (error) { setStatus(elements.recordStatus, error.message, "error"); } });

  elements.refreshSchemaButton.addEventListener("click", loadSchema);
  elements.objectSearch.addEventListener("input", renderObjectList);

  elements.objectLabel.addEventListener("input", updateObjectBuilderUi);
  elements.objectNameFieldType.addEventListener("change", updateObjectBuilderUi);
  elements.fieldLabel.addEventListener("input", updateFieldBuilderUi);
  elements.fieldType.addEventListener("change", updateFieldBuilderUi);
  elements.createObjectButton.addEventListener("click", createCustomObject);
  elements.createFieldButton.addEventListener("click", createCustomField);
  elements.previewObjectXmlButton.addEventListener("click", () => { elements.metadataPreview.textContent = objectPreview(collectObjectDefinition()); });
  elements.previewFieldXmlButton.addEventListener("click", () => { elements.metadataPreview.textContent = fieldPreview(collectFieldDefinition()); });

  elements.codeTypeSelect.addEventListener("change", loadCodeList);
  elements.codeSearch.addEventListener("input", renderCodeItems);
  elements.loadCodeListButton.addEventListener("click", loadCodeList);
  elements.codeEditor.addEventListener("input", () => {
    captureEditorSource();
    const file = activeCodeFile();
    elements.codeDirtyIndicator.textContent = file?.dirty ? "Unsaved changes" : "";
    elements.saveCodeButton.disabled = !file || !file.editable || !file.dirty;
    const activeTab = [...elements.codeFileTabs.querySelectorAll(".file-tab")].find((tab) => tab.classList.contains("active"));
    if (activeTab && file) activeTab.textContent = `${file.name}${file.dirty ? " •" : ""}`;
  });
  elements.saveCodeButton.addEventListener("click", saveActiveCode);
  elements.revertCodeButton.addEventListener("click", revertActiveCode);
  elements.copyCodeButton.addEventListener("click", async () => { if (await copyText(elements.codeEditor.value, elements.codeEditor)) notice("Code copied."); else notice("Select the code and copy it manually.", "warning"); });
  elements.downloadCodeButton.addEventListener("click", downloadCodeZip);
  elements.searchLoadedCodeButton.addEventListener("click", findInLoadedFiles);
  elements.insertSnippetButton.addEventListener("click", insertCodeSnippet);
  elements.analyzeActiveCodeButton.addEventListener("click", analyzeActiveCode);
  elements.newCodeButton.addEventListener("click", () => {
    const supported = ["ApexClass", "ApexTrigger", "LightningComponentBundle", "AuraDefinitionBundle", "ApexPage", "ApexComponent", "LightningMessageChannel"];
    elements.newCodeType.value = supported.includes(elements.codeTypeSelect.value) ? elements.codeTypeSelect.value : "ApexClass";
    elements.newCodeName.value = "";
    elements.newTriggerObject.value = "Account";
    updateNewCodeDialogTemplate();
    elements.newCodeDialog.showModal();
  });
  elements.newCodeType.addEventListener("change", updateNewCodeDialogTemplate);
  elements.newCodeName.addEventListener("input", updateNewCodeDialogTemplate);
  elements.newTriggerObject.addEventListener("input", updateNewCodeDialogTemplate);
  elements.createCodeButton.addEventListener("click", createCodeComponent);

  elements.executeAnonymousButton.addEventListener("click", executeAnonymous);
  elements.clearAnonymousButton.addEventListener("click", () => { elements.anonymousApexEditor.value = ""; elements.anonymousResult.textContent = "No execution result."; });
  elements.loadOrgCoverageButton.addEventListener("click", loadOrgCoverage);
  elements.loadTestClassesButton.addEventListener("click", loadTestClasses);
  elements.testClassSearch.addEventListener("input", renderTestClasses);
  elements.runTestsButton.addEventListener("click", runTests);
  elements.refreshTestStatusButton.addEventListener("click", () => refreshTestStatus(false));

  elements.refreshLogsButton.addEventListener("click", () => loadDebugLogs());
  elements.enableTraceButton.addEventListener("click", enableTrace);
  elements.autoRefreshLogs.addEventListener("change", toggleDebugAutoRefresh);
  elements.debugLogSearch.addEventListener("keydown", (event) => { if (event.key === "Enter") loadDebugLogs(); });
  elements.debugLogStatus.addEventListener("change", () => loadDebugLogs());
  elements.debugLogLimit.addEventListener("change", () => loadDebugLogs());
  elements.debugEventFilter.addEventListener("change", applyDebugFilter);
  elements.debugEventSearch.addEventListener("input", applyDebugFilter);
  elements.previousDebugEvent.addEventListener("click", () => { if (state.activeDebugEventIndex > 0) { state.activeDebugEventIndex -= 1; renderDebugTimeline(); renderActiveDebugEvent(); } });
  elements.nextDebugEvent.addEventListener("click", () => { if (state.activeDebugEventIndex < state.filteredDebugEvents.length - 1) { state.activeDebugEventIndex += 1; renderDebugTimeline(); renderActiveDebugEvent(); } });
  elements.downloadLogButton.addEventListener("click", () => { if (state.rawDebugLog) textDownload(`ApexLog-${state.selectedLog?.Id || Date.now()}.log`, state.rawDebugLog); });
  elements.downloadLogsZipButton.addEventListener("click", downloadFilteredLogsZip);
  elements.deleteLogButton.addEventListener("click", deleteCurrentLog);
  elements.copyDebugSummaryButton.addEventListener("click", async () => { const text = debugSummaryText(); if (text) { if (await copyText(text)) notice("Debug summary copied."); else notice("Unable to copy the debug summary.", "error"); } });
  document.querySelectorAll(".debug-subtab").forEach((button) => button.addEventListener("click", () => switchDebugSubview(button.dataset.debugView)));

  elements.refreshJobsButton.addEventListener("click", loadJobs);
  document.querySelectorAll(".jobs-subtab").forEach((button) => button.addEventListener("click", () => switchJobsSubview(button.dataset.jobsView)));
  elements.runAccessReportButton.addEventListener("click", runAccessReport);
  elements.accessObjectName.addEventListener("keydown", (event) => { if (event.key === "Enter") runAccessReport(); });

  elements.runRestButton.addEventListener("click", runRest);
  elements.runGraphqlButton.addEventListener("click", runGraphql);
  elements.startDeployButton.addEventListener("click", startDeployment);
  elements.refreshDeployButton.addEventListener("click", () => refreshDeployment(false));

  elements.runStaticAnalysisButton.addEventListener("click", () => renderFindings(elements.staticAnalysisResult, sourceFindings(elements.staticAnalysisInput.value, "Pasted source")));
  elements.convertIdButton.addEventListener("click", () => { try { elements.idConverterOutput.textContent = salesforceId18(elements.idConverterInput.value); } catch (error) { elements.idConverterOutput.textContent = error.message; } });
  elements.convertSoqlGraphqlButton.addEventListener("click", () => { try { elements.soqlGraphqlOutput.value = soqlToGraphql(elements.soqlGraphqlInput.value); } catch (error) { elements.soqlGraphqlOutput.value = error.message; } });
  elements.jsonToApexButton.addEventListener("click", () => { try { elements.jsonApexOutput.value = jsonToApex(elements.jsonApexInput.value, elements.jsonApexClassName.value.trim() || "GeneratedWrapper"); } catch (error) { elements.jsonApexOutput.value = error.message; } });
  elements.beautifyButton.addEventListener("click", () => { try { elements.beautifierOutput.value = formatJsonOrXml(elements.beautifierInput.value); } catch (error) { elements.beautifierOutput.value = error.message; } });
  elements.compareCodeButton.addEventListener("click", renderDiff);

  elements.clearHistoryButton.addEventListener("click", async () => { await chrome.storage.local.set({ queryHistory: [] }); renderHistory([]); });
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && document.activeElement === elements.soqlEditor) { event.preventDefault(); runQuery(); }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s" && elements.codePanel.classList.contains("active")) { event.preventDefault(); saveActiveCode(); }
  });
  window.addEventListener("beforeunload", () => { if (state.debugAutoRefreshTimer) clearInterval(state.debugAutoRefreshTimer); });
}

async function bootstrap() {
  await initializeTheme();
  installEvents();
  await loadLaunchContext();
  await loadHistory();
  updateRecordOperationUi();
  updateObjectBuilderUi();
  updateFieldBuilderUi();
  await initializeConnection();
}

bootstrap();
