# Publishing OrgCraft – Developer Tools for Salesforce

Support email: **sumanthreddy23141@gmail.com**

## Release files

- Local testing ZIP: `orgcraft-developer-tools-for-salesforce-v1.0.zip`
- Chrome Web Store ZIP: `orgcraft-developer-tools-for-salesforce-v1.0-webstore.zip`

The Web Store ZIP has `manifest.json` at its root.

## 1. Finalize the public project

Create a public GitHub repository, for example `orgcraft-developer-tools-for-salesforce`, and upload the unpacked source code. Add:

- `README.md`
- `LICENSE`
- `PRIVACY_POLICY.md`
- `SECURITY.md`
- `STORE_LISTING.md`
- Source files
- A Releases section containing versioned ZIPs

Enable GitHub Issues for normal bugs and feature requests. Direct security reports to the support email instead of public issues.

## 2. Host the privacy policy

Enable GitHub Pages or publish the policy on another public HTTPS website. The privacy-policy URL must be accessible without signing in.

After the repository is created, replace the repository placeholder in `PRIVACY_POLICY.md` and use the final public policy URL in the Chrome Web Store dashboard.

## 3. Register the publisher account

- Sign in to the Google account that will own the extension.
- Enable Google Account 2-Step Verification.
- Open the Chrome Web Store Developer Dashboard.
- Register as a developer and pay the one-time fee shown by Google.
- Set the publisher display name.
- Verify the contact email `sumanthreddy23141@gmail.com` if that is the publisher email you intend to use.
- Complete any trader/non-trader declaration requested by the dashboard.

## 4. Test the exact release package

- Unzip `orgcraft-developer-tools-for-salesforce-v1.0.zip`.
- Open `chrome://extensions`.
- Enable Developer mode.
- Remove or disable the previous unpacked build.
- Select **Load unpacked** and choose the folder containing `manifest.json`.
- Test production and sandbox login where permitted.
- Test automatic and manual connection.
- Test Session ID reveal/copy and verify that the displayed value clears.
- Test read-only functionality in a Developer Edition or sandbox.
- Test write, metadata, code, and deployment functionality only in a disposable sandbox.
- Run `npm test` and `npm run validate` from the extension root.

## 5. Prepare store assets

Create screenshots from the actual v1.0 interface. Recommended screenshots:

1. Dashboard and org limits
2. Query Workspace and results
3. Schema Explorer and Metadata Builder
4. Code Studio and Apex test tools
5. Debug Center and replay analysis

Use 1280 × 800 or 640 × 400 images. Never expose Session IDs, customer records, org IDs, company names, proprietary code, or sensitive logs.

Prepare:

- 128 × 128 extension icon
- At least one screenshot
- Optional 440 × 280 small promotional tile
- Optional 1400 × 560 marquee image

## 6. Create the Chrome Web Store item

- Open the Chrome Web Store Developer Dashboard.
- Choose **New item** or **Add new item**.
- Upload `orgcraft-developer-tools-for-salesforce-v1.0-webstore.zip`.
- Confirm that package validation succeeds.

Do not upload the local testing ZIP if it contains a parent directory above `manifest.json`.

## 7. Complete the Store listing

Use `STORE_LISTING.md` to fill in:

- Name: `OrgCraft – Developer Tools for Salesforce`
- Summary
- Detailed description
- Category: Developer Tools
- Language
- Icon and screenshots
- Homepage/source URL
- Support URL
- Privacy-policy URL

Keep every claim limited to functionality that has been tested and is included in the uploaded package.

## 8. Complete Privacy practices

Disclose that the extension locally handles:

- Authentication information, including Salesforce Session IDs
- Website/application content from Salesforce
- User-entered queries, code, and metadata

State that the extension does not sell or transmit this data to the developer and does not use remote code.

Explain each permission:

- `cookies`: locate the Salesforce `sid` cookie for user-requested automatic connection
- `storage`: temporary connection state, preferences, and query history
- `tabs`: find Salesforce tabs and open/focus the full-tab workbench
- `clipboardWrite`: copy user-requested content and explicitly revealed Session IDs
- Salesforce host permissions: communicate directly with Salesforce APIs

The answers must match the source code and the hosted privacy policy exactly.

## 9. Choose visibility

For the first release, prefer **Unlisted** or **Private trusted testers**. Test with several Salesforce developers before making the item Public.

Possible choices:

- Public: discoverable by everyone
- Unlisted: installable by anyone with the link
- Private/trusted testers: restricted to configured Google accounts
- Enterprise/domain distribution: restricted to an organization when available

## 10. Submit for review

- Save all Package, Store listing, Privacy, and Distribution fields.
- Resolve all dashboard warnings.
- Select **Submit for review**.
- Monitor the dashboard and `sumanthreddy23141@gmail.com` for review questions.

Do not announce a public launch until the item status is Published.

## 11. Test the approved Web Store build

After approval:

- Install the Web Store version in a clean Chrome profile.
- Test automatic connection, query execution, schema retrieval, and log retrieval.
- Confirm permissions shown during installation are expected.
- Confirm the privacy-policy and support links work.
- Test Chrome synchronization on another laptop if desired.

## 12. Publish later updates

For every update:

- Increase the version in `manifest.json` and `package.json`.
- Update `CHANGELOG.md`.
- Test the exact package.
- Build a new ZIP with `manifest.json` at the root.
- Open the existing item and use the Package tab to upload the new package.
- Update listing and privacy disclosures when features or data handling change.
- Submit the update for review.

Never reuse or decrease a previously uploaded version number.
