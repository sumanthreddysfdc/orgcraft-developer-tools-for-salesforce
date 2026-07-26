# Chrome Web Store Listing Copy

## Name

**OrgCraft – Developer Tools for Salesforce**

## Short description

Open-source workbench for Salesforce data, metadata, Apex, LWC, APIs, tests, deployments, and debug logs.

## Suggested category

Developer Tools

## Detailed description

OrgCraft is an open-source, full-tab developer workbench built for Salesforce administrators and developers.

Connect through the Salesforce browser session you already use, or provide an Instance URL and Session ID manually. OrgCraft communicates directly with the connected Salesforce environment and does not use analytics or a hosted application backend.

Core capabilities include:

- SOQL, SOSL, Tooling API, GraphQL, and REST workspaces
- Query plans, result tables, query history, and CSV export
- Object and field schema exploration
- Record read, create, update, upsert, and delete operations
- Custom object and custom field creation through Metadata API packages
- Apex, trigger, LWC, Aura, Visualforce, Lightning Message Channel, and Lightning Type tools
- Anonymous Apex, Apex tests, code coverage, and async job monitoring
- Debug-log search, replay-style analysis, governor-limit summaries, errors, variables, SOQL, DML, and callout inspection
- Metadata ZIP validation and deployment
- Permission, field-level-security, org-limit, and job analysis
- JSON-to-Apex, formatting, code comparison, ID conversion, and static checks

Security and privacy:

- No advertisements or analytics
- No hosted OrgCraft backend
- No remote executable JavaScript
- Salesforce API calls go directly from the extension to Salesforce
- Session IDs are treated as sensitive credentials and are not intentionally saved to synchronized Chrome storage

Use a sandbox or Developer Edition org before running write, deployment, metadata, Anonymous Apex, or destructive operations in production.

OrgCraft – Developer Tools for Salesforce is an independent open-source project and is not affiliated with, endorsed by, or sponsored by Salesforce, Inc.

Support: sumanthreddy23141@gmail.com

## Permission justifications

### cookies

Used only to locate the active Salesforce `sid` browser cookie when the user selects automatic connection. The value authenticates user-requested Salesforce API calls.

### storage

Used for temporary session connection state, launch context, query history, and user preferences. Sensitive connection information is kept in session storage rather than synchronized storage.

### tabs

Used to identify the Salesforce tab that launched OrgCraft, open or focus the full-tab workbench, find an active Salesforce tab for automatic connection, and return the user to the source Salesforce tab.

### clipboardWrite

Used only after a user action to copy generated content or an explicitly revealed Salesforce Session ID. A selectable-text fallback is provided when clipboard access is unavailable.

### Salesforce host permissions

Required to communicate directly with Salesforce REST, Tooling, Metadata, GraphQL, and related endpoints on Salesforce, Force.com, Salesforce Setup, and Visualforce domains.

## Data-use disclosure guidance

The extension handles authentication information and website/application content locally. It does not transmit that data to the developer. Chrome Web Store disclosures must exactly match the extension behavior and the hosted privacy policy.

## Required listing assets

- 128 × 128 icon: `src/assets/icon-128.png`
- At least one actual-product screenshot, recommended at 1280 × 800
- Optional small promotional tile: 440 × 280
- Optional marquee image: 1400 × 560

Do not include Session IDs, customer data, proprietary source code, company email addresses, org IDs, or sensitive debug logs in screenshots.
