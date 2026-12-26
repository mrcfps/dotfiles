# Ego Tab Reuse

This unpacked Chromium extension reuses a matching tab in the focused window.
It acts on the first eligible HTTP(S) navigation in a new foreground tab.
The full URL must match, including the query string and fragment. Among loaded
matches it prefers pinned tabs, then the most recently accessed one.

The extension selects the existing tab and checks the window again after
100 ms. It only closes the new tab if the selected tab is the intended
target, both URLs still match, and neither tab has a pending navigation.
An interrupted switch can leave two tabs open. The final check and tab
removal are separate browser operations.

Ego reports external links from macOS apps as `start_page`. These opens
use the final committed URL, including after an HTTP redirect. Other
server redirects, client redirects, background opens, navigation in
existing tabs, form submissions and history traversals are skipped.
Tabs are also left alone if they lose selection before navigation or
outlive the service worker's in-memory tracking.
The extension uses tabs and webNavigation to inspect tab
state and navigation events. It stores no browsing history and sends no
network requests.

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
