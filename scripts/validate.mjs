import { access, readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("manifest.json", root), "utf8"));
const appPath = "src/app/app.html";
const requiredFiles = [
  manifest.background.service_worker,
  appPath,
  "src/app/app.js",
  "src/app/app.css",
  "src/lib/salesforce-client.js",
  "src/lib/utils.js",
  "src/lib/debug-log.js",
  "src/lib/zip.js",
  "src/assets/icon-16.png",
  "src/assets/icon-32.png",
  "src/assets/icon-48.png",
  "src/assets/icon-64.png",
  "src/assets/icon-128.png",
  "README.md",
  "SECURITY.md",
  "PRIVACY_POLICY.md",
  "STORE_LISTING.md",
  "PUBLISHING_GUIDE.md",
  "LICENSE"
];

for (const file of requiredFiles) await access(new URL(file, root));
if (manifest.manifest_version !== 3) throw new Error("Manifest V3 is required.");
if (manifest.name !== "OrgCraft – Developer Tools for Salesforce") throw new Error("The extension must be branded as OrgCraft – Developer Tools for Salesforce.");
if (!manifest.icons?.["128"] || !manifest.action?.default_icon?.["32"]) throw new Error("OrgCraft icons are required.");
if (manifest.side_panel) throw new Error("Version 1.0 must open in a full browser tab, not a side panel.");
for (const permission of ["cookies", "storage", "tabs", "clipboardWrite"]) {
  if (!manifest.permissions.includes(permission)) throw new Error(`${permission} permission is required.`);
}
if (!manifest.host_permissions.some((host) => host.includes("salesforce.com"))) throw new Error("Salesforce host permissions are required.");

const appHtml = await readFile(new URL(appPath, root), "utf8");
if (/src=["']https?:\/\//i.test(appHtml)) throw new Error("Remote executable scripts are not allowed.");
if (!appHtml.includes('src="app.js"')) throw new Error("The full-tab application script is missing.");
if (!appHtml.includes("currentSessionIdOutput") || !appHtml.includes("copyVisibleSessionButton")) throw new Error("The selectable Session ID copy fallback is missing.");
const appJs = await readFile(new URL("src/app/app.js", root), "utf8");
const backgroundJs = await readFile(new URL(manifest.background.service_worker, root), "utf8");
if (!backgroundJs.includes("chrome.action.onClicked")) throw new Error("The extension action must launch the full-tab workbench.");
if (!backgroundJs.includes("chrome.tabs.create")) throw new Error("The extension must open the workbench in a new browser tab.");
if (!appJs.includes("legacyCopyText") || !appJs.includes("selectTextField")) throw new Error("Robust clipboard fallback is missing.");

const htmlIds = new Set([...appHtml.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
const referencedIds = new Set([...appJs.matchAll(/elements\.([A-Za-z0-9_]+)/g)].map((match) => match[1]));
const missingIds = [...referencedIds].filter((id) => !htmlIds.has(id));
if (missingIds.length) throw new Error(`Application element IDs are missing: ${missingIds.join(", ")}`);

for (const file of [
  "src/background.js",
  "src/lib/salesforce-client.js",
  "src/lib/utils.js",
  "src/lib/debug-log.js",
  "src/lib/zip.js",
  "src/app/app.js"
]) {
  execFileSync(process.execPath, ["--check", new URL(file, root).pathname], { stdio: "pipe" });
}

const client = await import(new URL("src/lib/salesforce-client.js", root));
for (const name of [
  "dashboard", "queryPlan", "recordRequest", "createCustomObject", "createCustomField",
  "getOrgCoverage", "getDebugLogBodies", "deleteDebugLog", "listJobs", "abortJob", "accessReport"
]) {
  if (typeof client[name] !== "function") throw new Error(`Missing Salesforce client export: ${name}`);
}

console.log(`Validated ${manifest.name} v${manifest.version}: full-tab launcher, manifest, permissions, files, element references, CSP policy, Salesforce client exports, and JavaScript syntax.`);
