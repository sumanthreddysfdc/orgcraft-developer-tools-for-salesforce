# OrgCraft – Developer Tools for Salesforce

OrgCraft is an open-source Chrome Manifest V3 developer workbench for Salesforce. Clicking the extension icon opens a dedicated browser tab rather than a narrow side panel.

The project is intentionally backend-free. Salesforce API calls run from the packaged extension through the current user's Salesforce session and permissions.

## Version 1.0 highlights

### Full-tab workbench

- Opens or focuses one reusable toolkit tab when the toolbar icon is clicked.
- Remembers the Salesforce tab that launched the workbench.
- Supports automatic browser-session discovery and manual Instance URL + Session ID connection.
- Provides an explicit, warned action for copying the current Session ID.
- Supports light and dark appearance.


### Reliable Session ID copying

1. Open **Connection**.
2. Select **Reveal & copy Session ID** and accept the security warning.
3. OrgCraft – Developer Tools for Salesforce attempts to copy the complete value automatically.
4. The full Session ID and Instance URL are also shown in selectable read-only fields.
5. Use **Copy Session ID**, **Select text**, or the normal `Command+C` / `Ctrl+C` shortcut if Chrome blocks the first clipboard attempt.
6. The displayed value is cleared automatically after 60 seconds and immediately when the dialog closes.

A Session ID grants API access as the connected Salesforce user. Never place it in source control, screenshots, chat, email, tickets, or logs.

### Developer dashboard

- Organization identity and API version.
- API/platform limit usage.
- Aggregate Apex code coverage.
- Recent failed or aborted Apex jobs.
- Quick links to Setup, Developer Console, Apex Jobs, Apex Test Execution, Debug Logs, and Deployment Status.

### Query and data workbench

- SOQL and SOSL execution.
- Standard REST Query, Query All, and Tooling API query modes.
- Query-plan retrieval for SOQL optimization.
- Pagination up to the selected record limit.
- Result tables and CSV export.
- Single-record read, create, update, upsert, and delete operations.
- Source-tab record inspection.
- Local query history.

### Schema and metadata builder

- Global object explorer.
- Field, relationship, and object metadata inspection.
- Starter-query generation.
- Custom-object creation through a generated Metadata API deployment package.
- Custom-field creation for:
  - Text, Text Area, and Long Text Area
  - Number, Currency, and Percent
  - Checkbox
  - Date and Date/Time
  - Email, Phone, and URL
  - Picklist and Multi-Select Picklist
  - Lookup and Master-Detail
  - Auto Number
- Metadata package preview.
- Validate-only deployment mode.

### Code Studio

- Browse and edit Apex classes and triggers.
- Browse and edit Lightning Web Components and Aura definitions.
- Browse and edit Visualforce pages and components.
- Browse Lightning Message Channels and Lightning Types where exposed by the org APIs.
- Create Apex classes, triggers, LWC bundles, Aura bundles, Visualforce components, and Lightning Message Channels.
- Org-wide code search.
- Local static checks for common Apex and LWC concerns.
- Snippet insertion.
- Copy, revert, save/deploy, and source ZIP backup.
- Keyboard save with `Ctrl+S` or `Command+S`.

### Apex and test tools

- Execute Anonymous Apex.
- Load and run selected Apex test classes.
- Poll asynchronous test execution.
- Show test outcomes, stack traces, and coverage.
- Display org-wide aggregate Apex coverage.

### Debug Center

- Create or extend a trace flag with configurable Apex and Database log levels.
- Search and filter Apex logs.
- Optional live-tail refresh every five seconds.
- Download one log or all currently filtered logs as a ZIP.
- Delete a selected log.
- Replay-style event timeline.
- Previous/next event navigation.
- Variable-state reconstruction at the selected event.
- Separate views for governor limits, SOQL/DML, and errors.
- Parsed metrics for exceptions, SOQL, DML, and callouts.
- Governor-limit usage and hotspot summaries.
- Copyable diagnostic summary.
- Raw log download remains available for full-fidelity inspection.

This is a log-replay and analysis experience. It is not a replacement for Salesforce's licensed real-time Interactive Debugger.

### Jobs and access analysis

- Async Apex job view.
- Scheduled job view.
- Apex Flex Queue view.
- Abort supported jobs.
- Aggregate profile and permission-set CRUD analysis for an object.
- Aggregate field-level security analysis.

### APIs, deployment, and utilities

- REST API explorer.
- GraphQL explorer.
- Metadata ZIP deployment.
- Validate-only deployment.
- Deployment status polling and test-level selection.
- SOQL-to-GraphQL starter conversion.
- JSON-to-Apex wrapper generation.
- JSON/XML beautifier.
- Side-by-side line comparison.
- Salesforce 15-character to 18-character ID conversion.
- Static source analysis for pasted code.

## Install locally

1. Download and unzip the release.
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode**.
4. Remove or disable an older unpacked OrgCraft – Developer Tools for Salesforce version.
5. Select **Load unpacked**.
6. Choose the folder containing `manifest.json`.
7. Refresh the Salesforce browser tab.
8. Click the OrgCraft – Developer Tools for Salesforce extension icon.
9. The workbench opens in a new browser tab.
10. Select **Connect** and use automatic detection or a manual Instance URL + Session ID.

## Recommended first test

Use a sandbox or Developer Edition org and begin with read-only operations:

```sql
SELECT Id, Name
FROM Account
ORDER BY LastModifiedDate DESC
LIMIT 20
```

For custom objects, fields, or deployment packages, enable **Validate only** first. Review the generated metadata preview before starting the deployment.

## Development

Requirements: Node.js 20 or later.

```bash
npm test
npm run validate
```

No build or bundling step is required. All JavaScript is packaged locally with the extension.

## Supported Salesforce host patterns

- `*.salesforce.com`
- `*.force.com`
- `*.salesforce-setup.com`
- `*.visualforce.com`

Enhanced-domain and legacy-domain behavior can vary. Manual connection is available when automatic cookie discovery is not sufficient.

## Permissions and limitations

Every operation runs with the connected Salesforce user's permissions. Functionality can therefore vary by Salesforce edition, API access, setup visibility, object permissions, field-level security, author permissions, managed-package protection, and metadata-type support.

Important limitations:

- This package was statically validated and unit-tested in the development environment, but it was not live-tested against the user's Salesforce org.
- The extension cannot promise literal parity with every present or future feature of Salesforce Inspector, Lightning Studio, Developer Console, Workbench, Salesforce CLI, or licensed Salesforce debugging products.
- Record writes, Anonymous Apex, metadata changes, log deletion, and job abortion can alter an org. Use a sandbox first.
- Bulk API 2.0 import/export, package.xml visual generation, org-to-org metadata comparison, Platform Event/CDC streaming, dependency graphs, and Git integration are candidates for later releases rather than completed version 1.0 features.

## Privacy

The extension has no analytics, advertisements, hosted backend, or remote executable code. Review [SECURITY.md](SECURITY.md) before using manual Session ID features.

## Publishing resources

- [PUBLISHING_GUIDE.md](PUBLISHING_GUIDE.md)
- [STORE_LISTING.md](STORE_LISTING.md)
- [PRIVACY_POLICY.md](PRIVACY_POLICY.md)

Use the separately generated `orgcraft-developer-tools-for-salesforce-v1.0-webstore.zip` for Chrome Web Store upload because it places `manifest.json` at the ZIP root.

## License

MIT


## Trademark notice

OrgCraft – Developer Tools for Salesforce is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Salesforce, Inc. Salesforce and related marks belong to their respective owners.


## Support

Email: **sumanthreddy23141@gmail.com**
