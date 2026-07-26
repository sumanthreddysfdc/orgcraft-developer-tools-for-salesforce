import {
  abortJob,
  accessReport,
  checkDeployStatus,
  connectAuto,
  connectManual,
  connectionStatus,
  copyCurrentSessionId,
  createCode,
  createCustomField,
  createCustomObject,
  dashboard,
  deleteDebugLog,
  deployMetadataZip,
  describeGlobal,
  describeObject,
  disconnect,
  enableTraceFlag,
  executeAnonymous,
  getApexTestStatus,
  getCodeItem,
  getDebugLogBody,
  getDebugLogBodies,
  getOrgCoverage,
  graphqlRequest,
  listApexClasses,
  listCode,
  listDebugLogs,
  listJobs,
  queryPlan,
  recordRequest,
  restRequest,
  runApexTests,
  runQuery,
  saveCode,
  searchOrgCode,
  serializeError
} from "./lib/salesforce-client.js";

const APP_PATH = "src/app/app.html";
const LAUNCH_CONTEXT_KEY = "salesforceOrgCraftLaunchContext";

async function configureRuntime() {
  try {
    if (chrome.storage?.session?.setAccessLevel) {
      await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    }
  } catch (error) {
    console.warn("Unable to configure session storage access", error);
  }
}

async function saveLaunchContext(tab) {
  const value = {
    tabId: tab?.id || null,
    url: tab?.url || "",
    title: tab?.title || "",
    timestamp: new Date().toISOString()
  };
  await chrome.storage.session.set({ [LAUNCH_CONTEXT_KEY]: value });
  return value;
}

async function getLaunchContext() {
  const stored = await chrome.storage.session.get(LAUNCH_CONTEXT_KEY);
  return stored?.[LAUNCH_CONTEXT_KEY] || null;
}

async function openApplication(tab) {
  await saveLaunchContext(tab);
  const appUrl = chrome.runtime.getURL(APP_PATH);
  const existing = await chrome.tabs.query({ url: appUrl });
  if (existing.length) {
    const target = existing[0];
    await chrome.tabs.update(target.id, { active: true });
    if (target.windowId) await chrome.windows.update(target.windowId, { focused: true });
    return;
  }
  await chrome.tabs.create({ url: appUrl });
}

chrome.runtime.onInstalled.addListener(configureRuntime);
chrome.runtime.onStartup.addListener(configureRuntime);
chrome.action.onClicked.addListener(openApplication);
configureRuntime();

const handlers = {
  "connection:auto": () => connectAuto(),
  "connection:manual": (message) => connectManual(message),
  "connection:status": () => connectionStatus(),
  "connection:disconnect": () => disconnect(),
  "connection:copySession": () => copyCurrentSessionId(),
  "connection:launchContext": () => getLaunchContext(),
  "sf:dashboard": () => dashboard(),
  "sf:describeGlobal": () => describeGlobal(),
  "sf:describeObject": (message) => describeObject(message.objectName),
  "sf:query": (message) => runQuery(message.soql, message.maxRecords, message.options),
  "sf:queryPlan": (message) => queryPlan(message.soql),
  "sf:recordRequest": (message) => recordRequest(message),
  "sf:createCustomObject": (message) => createCustomObject(message.definition),
  "sf:createCustomField": (message) => createCustomField(message.definition),
  "sf:listCode": (message) => listCode(message.codeType),
  "sf:getCodeItem": (message) => getCodeItem(message.codeType, message.id),
  "sf:saveCode": (message) => saveCode({ type: message.codeType, fileId: message.fileId, parentId: message.parentId, source: message.source }),
  "sf:createCode": (message) => createCode({ type: message.codeType, name: message.name, source: message.source, tableEnumOrId: message.tableEnumOrId }),
  "sf:codeSearch": (message) => searchOrgCode(message.searchText),
  "sf:executeAnonymous": (message) => executeAnonymous(message.apexBody),
  "sf:listApexClasses": () => listApexClasses(),
  "sf:runApexTests": (message) => runApexTests(message.classIds),
  "sf:getApexTestStatus": (message) => getApexTestStatus(message.jobId),
  "sf:orgCoverage": () => getOrgCoverage(),
  "sf:listDebugLogs": (message) => listDebugLogs(message.filters),
  "sf:getDebugLogBody": (message) => getDebugLogBody(message.logId),
  "sf:getDebugLogBodies": (message) => getDebugLogBodies(message.logIds),
  "sf:deleteDebugLog": (message) => deleteDebugLog(message.logId),
  "sf:enableTraceFlag": (message) => enableTraceFlag(message.minutes, message.levels),
  "sf:listJobs": () => listJobs(),
  "sf:abortJob": (message) => abortJob(message.jobId),
  "sf:accessReport": (message) => accessReport(message.objectName),
  "sf:restRequest": (message) => restRequest(message),
  "sf:graphql": (message) => graphqlRequest(message),
  "sf:deployZip": (message) => deployMetadataZip(message),
  "sf:deployStatus": (message) => checkDeployStatus(message.id)
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const handler = handlers[message?.type];
  if (!handler) return false;
  Promise.resolve(handler(message))
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => sendResponse({ ok: false, error: serializeError(error) }));
  return true;
});
