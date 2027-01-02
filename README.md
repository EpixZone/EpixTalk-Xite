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

## Share files and films

Choose **Attach from Lockr** in the editor to select existing files. You
can also drop files or paste a screenshot into the draft. Choose the
destination in Lockr and review the file permissions before uploading.
When the links appear, review the draft before posting the topic or comment.
Cancel a pending attachment to keep editing without it.

Thumbnail creation is off by default. In **Review attachments**, check
**Create thumbnails for these images and videos** for this batch only.
For a shared public file, choose **…** then **Show thumbnail** to view
the small image or video poster. Unlock private thumbnails in Lockr.

Paste a copied xID picture address into a topic or comment. Epix Talk
converts the local address to an
`epix://<address>/data/users/<name>.epix/avatar.png?sha512=<digest>`
link. Each reader's node fetches the signed picture when it comes into
view, even if the node uses a different port. A replacement picture
requires a new link. The original link stays pinned to the old digest.

In a Lockr, choose **Share** on a file. Paste its
`epix://<address>/?file=<id>` link or the corresponding local Xite URL.
Epix Talk saves both forms as the portable file link. Markdown
links and image syntax also work. Code samples stay as text.

Choose **Show** to request access. EpixNet manages the read
permission for that whole Lockr. Opening the discussion does not contact
remote peers for the linked file. After approval the viewer reads the signed manifest,
the catalog and only the selected public file's chunks. Close the preview
to stop new reads. Choose **Open in Lockr** to unlock encrypted files.
Epix Talk never asks for a Lockr key. Keep password links out of public
posts and send the password separately.

Images, audio and video use the browser's supported formats. Isolated
EpixNet tabs stream ranges through a local service worker. Without one,
the viewer can buffer up to 16 MiB in memory. PDFs render page by page
with a local PDF.js worker and range reads. HTML and SVG stay out of
the viewer.

Paste a DeFlix film link (`epix://<address>/?Watch/<id>`) or a signed
media link from another Xite (`epix://<address>/<path>?sha512=<digest>`).
You can also paste the local URL from your browser. Choose **Show** and
approve the source Xite to start streaming. For a film link,
**Open source Xite** takes you to the original film page.

The [EpixFiles viewer](https://github.com/EpixZone/epixframe) reopens
visible previews when the read grant, file and any required viewer are
already on the node. Missing files stay behind **Show**. Reopening never
downloads missing content or asks for access. Only the configured xID
photo slot can load without a grant.
See `js/utils/SharedFiles.js` for the integration.

Choose **Show** for images, audio, video and PDFs. **Download** saves a ZIP
through the browser. For a Lockr ID, a filename in the Markdown link title
can suggest an icon before access is granted. The signed catalog determines
the file type. Opening the page never saves an archive.

Choose **…** then **Open source lockr** to open that file in the owner's
Lockr. A personal Lockr is an independent clone of the template. Only the
owner sees file management controls. For ordinary signed paths and user
slots, **Open source Xite** opens the publishing Xite.

**×** closes the preview. For optional downloads, EpixNet asks before
removing the local copy. Dismiss the prompt to keep it. Leaving the page
keeps your downloads.

Select the signal bars on an audio or video player to see downloaded
chunks, buffering, speed and peer details.

Include `js/lib/epix-files.js`, `js/utils/SharedFiles.js` and
`lockr-worker.js` when signing a release. Keep the worker local so it
can serve ranges from this Xite. Only PDFs need the optional Epix Lockr
Xite declared in `content.json`. EpixNet asks before downloading it.
The viewer loads three [pinned scripts from Epix Lockr](https://github.com/EpixZone/EpixLockr-Xite/blob/3d73aba10d6df2527fcb6f74e19415023ac2f9f8/docs/shared-viewer.md)
from the installed copy. Update the address and all three hashes together
when changing releases.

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

When the forum accepts a path-bound classical signature, Talk identifies the
signature used for that record. A missing context, missing required proof or
signing error stops the write. Talk never retries without the path. Existing
signed versions remain in their collections.

A second device linked to the same xID can edit or delete topics and comments
when the node supports `xid_record_edits`. Its edit carries the original
post ID and references the creator's signature. Sync the forum first so the
device can find the original version.

The forum's per-collection size limits cover the full signed history, including
edits and deletions. Each hybrid proof adds about 7 KiB. Check the
`merge_files` allowances in `data/users/content.json` when planning capacity.
Changing those limits requires publishing an updated signed user policy.

## Live updates

The topic list, discussion and comments use EpixFrame’s `watchDbQuery`.
Each active query reads the local database on relevant file changes and
catches up when the tab becomes visible or the wrapper reconnects. A burst
during a read queues one more read. Changing a search, sort order or page
size replaces its subscription and discards any outstanding result.

Reports and pins can change independently of the posts. EpixTalk reapplies
them to the displayed rows when their own data arrives. An active editor
keeps its draft even if a remote change removes the row.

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
responses. Use the Epix Lockr revision pinned in `.github/workflows/tests.yml`
for the shared PDF test. Install Playwright outside the site and set these paths.

```sh
export EPIX_LOCKR_TEST_XITE=/path/to/EpixLockr-Xite
export EPIX_BROWSER_TEST_TOOLS=/path/to/node_modules
export EPIX_CHROMIUM_PATH=/path/to/chromium
export PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="$EPIX_CHROMIUM_PATH"
node --test tests/*.browser.cjs
node tests/branding-browser.cjs
```

The checks cover live updates, reconnects, search and navigation cleanup,
moderation, editing, deletion, avatars during sync, empty and nested groups,
admin signing, branding persistence and mobile light/dark layouts. The color tests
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
