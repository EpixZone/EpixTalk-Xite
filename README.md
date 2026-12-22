# Epix Talk

Decentralized forum with xID identity on [EpixNet](https://epixnet.io).

## Features

- Topic threads with groups and categories
- Markdown support with syntax highlighting
- xID-authenticated user profiles
- Upvote system for topics and comments
- Admin/moderator roles with report queue
- Inline content editing for authors
- Newsfeed subscriptions
- 10 language translations

## Structure

```
epix1talk58lw26c0cyrtuu8axptne2p6zf33s7xxwu/
├── index.html
├── content.json
├── dbschema.json          # EpixTalk DB (v2)
├── LICENSE                # MIT
├── css/
│   └── all.css            # Bundled stylesheet
├── js/
│   ├── EpixTalk.js        # Main app (extends EpixFrame)
│   ├── TopicList.js       # Topic listing and groups
│   ├── TopicShow.js       # Topic detail + comments
│   ├── User.js            # xID auth and voting
│   ├── UserProfile.js     # User profile pages
│   ├── Admin.js           # Moderation panel
│   ├── lib/               # jQuery, EpixFrame, marked, highlight
│   └── utils/             # LogMixin, Text, Time, Translate, etc.
├── languages/             # da, fa, fr, hu, it, pl, sk, uk, zh, zh-tw
└── data-default/
    ├── admin/
    │   ├── admin-settings.json
    │   └── content-default.json
    └── users/
        └── content-default.json
```

## Database

- **File:** `data/users/epix_talk.db`
- **Tables:** `topic`, `topic_vote`, `comment`, `comment_vote`, `report`

## Signing forum records

Epix Talk passes the destination merge file to `recordSign` for each topic,
comment, vote, report, moderation action and legacy import. The node binds the
record to that file and forum in `ctx`. When the node advertises
`serverInfo.hybrid_record_signing`, Talk requires the returned ML-DSA-65 proof
alongside the secp256k1 signature. The node verifies both during the merge.

Older nodes that can bind a record to a path can still sign classical records
with a notice. A missing context, missing required proof or signing error stops
the write. Talk never retries without the path. Existing signed versions remain
in their collections.

The forum's per-collection size limits cover the full signed history, including
edits and deletions. Each hybrid proof adds about 7 KiB. Check the
`merge_files` allowances in `data/users/content.json` when planning capacity.
Changing those limits requires publishing an updated signed user policy.

## Tech Stack

- Vanilla ES6 JavaScript (no build step)
- jQuery + plugins
- EpixFrame WebSocket bridge
- marked.js + highlight.js
- All JS wrapped in IIFEs

## License

MIT

## Regression checks

Run the dependency-free checks with Node.js 22.13 or newer:

```sh
node --test tests/*.test.cjs
```

The browser checks use Chromium, the real page scripts, and controlled EpixFrame
responses. Install Playwright outside the site, then point the tests at it:

```sh
export EPIX_BROWSER_TEST_TOOLS=/path/to/node_modules
export EPIX_CHROMIUM_PATH=/path/to/chromium
export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$EPIX_CHROMIUM_PATH"
node --test tests/editor-controls.browser.cjs tests/avatar-refresh.browser.cjs
node tests/branding-browser.cjs
```

The checks cover repeated editing, query completion order, delete confirmation
and failures, avatars during sync, empty and nested groups, admin signing,
branding persistence and retries, and mobile light/dark layouts. The color tests
check OKLab lightness, sRGB gamut, and accent text contrast across hues.

To check clone initialization against a running EpixNet node, use an isolated
test profile with this checkout loaded as its source xite:

```sh
EPIX_TEST_SOCKET=/path/to/test-profile/admin.sock \
EPIX_CLONE_SOURCE=epix1... \
node --test tests/clone-admin.native.cjs
```

This check creates a new clone, checks its empty admin settings, and signs its
first pin through the real backend. Publication is stubbed to keep the check
local, so it does not test peer delivery. The source xite must contain the new
admin defaults. The node must support both signed clone initialization and
the `fileWriteSign` transaction from [EpixNet #740](https://github.com/EpixZone/EpixNet/pull/740).

Admin saves submit the new settings and the exact previously read bytes in one
transaction. Rejected signatures and stale edits preserve the stored settings.
Publishing happens after that signed local commit; a publication failure leaves
the accepted local change available. Older nodes reject the save with an update
prompt.

The logo also controls the icon in the EpixNet wrapper and dashboard. SVG uploads
are decoded as images. The forum signs a square PNG at
`data/admin/forum-icon.png` alongside the admin settings. When distributing
this update, sign both the admin manifest and the root manifest to include the
new icon and its clone default. On an existing clone, the owner's first
appearance save stages the favicon path in the preserved root manifest. Sign and
publish that manifest in the wrapper. Later logo changes use the admin signature.
