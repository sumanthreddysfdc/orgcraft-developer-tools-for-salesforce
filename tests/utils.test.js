import test from "node:test";
import assert from "node:assert/strict";
import {
  collectColumns,
  flattenRecord,
  formatJsonOrXml,
  formatSoql,
  inferObjectName,
  isSalesforceHost,
  jsonToApex,
  normalizeApiHost,
  normalizeInstanceUrl,
  soqlToGraphql,
  toCsv
} from "../src/lib/utils.js";
import { analyzeDebugLog, parseDebugLog } from "../src/lib/debug-log.js";
import { createZip } from "../src/lib/zip.js";

test("detects Salesforce hosts", () => {
  assert.equal(isSalesforceHost("example.lightning.force.com"), true);
  assert.equal(isSalesforceHost("example.com"), false);
});

test("normalizes Lightning, Setup, and full URLs", () => {
  assert.equal(normalizeApiHost("acme--qa.sandbox.lightning.force.com"), "acme--qa.sandbox.my.salesforce.com");
  assert.equal(normalizeApiHost("acme--qa.sandbox.my.salesforce-setup.com"), "acme--qa.sandbox.my.salesforce.com");
  assert.equal(normalizeInstanceUrl("https://acme.my.salesforce.com/lightning/page/home"), "https://acme.my.salesforce.com");
});

test("flattens relationship fields and removes attributes", () => {
  const flattened = flattenRecord({
    attributes: { type: "Contact" },
    Id: "003xx",
    Account: { attributes: { type: "Account" }, Name: "Acme" },
    Active__c: true
  });
  assert.deepEqual(flattened, { Id: "003xx", "Account.Name": "Acme", Active__c: true });
});

test("collects columns in first-seen order", () => {
  assert.deepEqual(collectColumns([{ Id: 1, Name: "A" }, { Id: 2, Email: "b@example.com" }]), ["Id", "Name", "Email"]);
});

test("creates escaped CSV with BOM", () => {
  const csv = toCsv([{ Name: 'Acme, "Inc"', Note: "Line 1\nLine 2" }], ["Name", "Note"]);
  assert.equal(csv.startsWith("\uFEFF"), true);
  assert.match(csv, /"Acme, ""Inc"""/);
  assert.match(csv, /"Line 1\nLine 2"/);
});

test("formats and infers SOQL", () => {
  const formatted = formatSoql("select Id, Name from Account where Name != null order by Name limit 20");
  assert.match(formatted, /^SELECT /);
  assert.match(formatted, /\nFROM Account/);
  assert.equal(inferObjectName(formatted), "Account");
});

test("converts simple SOQL to Salesforce GraphQL shape", () => {
  const graphql = soqlToGraphql("SELECT Id, Name, Owner.Name FROM Account LIMIT 10");
  assert.match(graphql, /Account\(first: 200\)/);
  assert.match(graphql, /Owner \{/);
  assert.match(graphql, /Name \{ value \}/);
});

test("generates Apex wrapper classes from JSON", () => {
  const apex = jsonToApex('{"name":"Acme","active":true,"address":{"city":"Atlanta"}}', "AccountPayload");
  assert.match(apex, /public class AccountPayload/);
  assert.match(apex, /public String name;/);
  assert.match(apex, /public Boolean active;/);
  assert.match(apex, /public class Address/);
});

test("beautifies JSON", () => {
  assert.equal(formatJsonOrXml('{"a":1}'), '{\n  "a": 1\n}');
});

test("parses Apex debug events and variable assignments", () => {
  const parsed = parseDebugLog([
    "12:00:00.000 (100)|EXECUTION_STARTED",
    "12:00:00.001 (200)|VARIABLE_ASSIGNMENT|x|0x1|42",
    "12:00:00.002 (300)|USER_DEBUG|DEBUG|hello",
    "12:00:00.003 (400)|EXECUTION_FINISHED"
  ].join("\n"));
  assert.equal(parsed.eventCount, 4);
  assert.equal(parsed.events[1].payload.variable, "x");
  assert.equal(parsed.events[2].payload.message, "hello");
});

test("creates a valid ZIP signature", () => {
  const zip = createZip([{ name: "hello.txt", data: "hello" }]);
  assert.deepEqual([...zip.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  assert.deepEqual([...zip.slice(-22, -18)], [0x50, 0x4b, 0x05, 0x06]);
});


test("summarizes debug log governor usage and operations", () => {
  const text = [
    "12:00:00.000 (100)|EXECUTION_STARTED",
    "12:00:00.001 (200)|SOQL_EXECUTE_BEGIN|[1]|Aggregations:0|SELECT Id FROM Account",
    "12:00:00.002 (300)|SOQL_EXECUTE_END|[1]|Rows:3",
    "12:00:00.003 (400)|DML_BEGIN|[2]|Op:Update|Type:Account|Rows:2",
    "12:00:00.004 (500)|EXCEPTION_THROWN|[3]|System.DmlException|Example failure",
    "Number of SOQL queries: 1 out of 100",
    "Maximum CPU time: 5000 out of 10000",
    "12:00:00.005 (600)|EXECUTION_FINISHED"
  ].join("\n");
  const parsed = parseDebugLog(text);
  const analysis = analyzeDebugLog(text, parsed);
  assert.equal(analysis.stats.soql, 1);
  assert.equal(analysis.stats.soqlRows, 3);
  assert.equal(analysis.stats.dml, 1);
  assert.equal(analysis.stats.exceptions, 1);
  assert.equal(analysis.hotspots[0].percent, 50);
});
