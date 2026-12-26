# Ego Tab Reuse

This unpacked Chromium extension reuses a matching tab in the focused window.
It handles the first eligible HTTP(S) navigation in a new foreground tab
and explicit address bar edits in existing web tabs. The full URL must
match, including query and fragment. Among loaded matches it prefers
pinned tabs, then the most recently accessed one.

The extension selects the match and checks the window again after 100 ms.
It closes the source tab only if the target is active, both URLs still
match and neither tab is navigating. It then verifies that the source is
gone and the same target is still selected before doing one normal reload.
Changing tabs manually does not trigger a reload. A failed or interrupted
switch can leave two tabs open. Verification and removal are separate
browser operations.

Closing an edited tab also closes its back history. Reloading the target
can reset unsaved edits and other in-page state. Pinned source tabs are
left alone.

## Navigation rules

- Existing tabs require a changed address and an explicit `typed` event
  with `from_address_bar`. A fragment-only edit uses the browser's
  fragment update event. Following a link, going back, reloading or
  submitting a form in an existing tab does not trigger reuse.
- Ego reports external macOS opens as `start_page`. Only these opens
  may match after an HTTP redirect. Client redirects are ignored.
- Background opens and history traversals are skipped. If the worker
  loses the new-tab record, ordinary navigation stays untouched.

The extension uses tabs and webNavigation to inspect tab state and
navigation events. It stores no history and sends no telemetry.

## Install or update

From the repository root, copy the extension to a stable directory.

```sh
mkdir -p "$HOME/.local/share/ego-tab-reuse"
install -m 644 tools/ego-tabs/extension/* "$HOME/.local/share/ego-tab-reuse/"
```

Open `chrome://extensions` in Ego, enable Developer mode and choose
**Load unpacked**. In the macOS file dialog press Command-Shift-G and
enter `~/.local/share/ego-tab-reuse`. Select that directory. Disable any
other automatic duplicate closer so it cannot close a tab before the
switch completes. Leave Developer mode enabled while using the extension.

After updating the files, click **Reload** on Ego Tab Reuse. To revert,
disable Ego Tab Reuse and re-enable your previous extension.

## Verify

Run `node --test tools/ego-tabs/reuse.test.mjs` with Node.js 20 or later.
For a browser check, open two distinct pages A and B in a normal window.
Open A again in a new foreground tab. The original A should be selected
and two tabs should remain. Change the URL fragment and repeat. This time
the new tab should stay open.

To check external opens on macOS, switch back to B and run
`open -a "ego lite" "https://example.org/"` with A's URL in place of
the example. Check that Ego selected the original A and removed the new tab.

To check an existing tab, replace B's address with A's URL and press
Enter. Only the original A should remain, with one reload. Following an
ordinary same-tab link from B to A should instead leave both tabs open.
