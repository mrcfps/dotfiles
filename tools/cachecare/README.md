# cachecare

A per-user macOS cache cleaner. Requires Command Line Tools with Python 3.9+ and Git.
Install separately from the dotfiles symlinks.

```sh
mkdir -p ~/.local/bin
install -m 755 tools/cachecare/cachecare.py ~/.local/bin/cachecare
cachecare preview -v
cachecare enable --threshold 80 --days 14 --root "$HOME/Projects"
cachecare status
```

The LaunchAgent checks the home volume daily at 04:15 local time while logged in.
At or above the threshold reported by `df -k`, it makes one pass over eligible
caches. The threshold controls when to run. There is no free space guarantee.
Logs go to `~/Library/Logs/cachecare/daily.log`.

- `cachecare` previews. Add `-v` to see paths.
- `cachecare auto` applies the threshold. `cachecare clean` skips the threshold.
  Both permanently delete eligible items. The default age is 14 days.
- Repeat `--root` for additional project trees under home. Manual runs reuse
  scheduled roots and the Colima switch. Specify custom days and threshold again
  for manual runs if different from the defaults.
- Add `--colima` to include unused Docker build cache on the default local Colima
  socket. Docker estimates are excluded. Use `--no-colima` to override.
- `cachecare disable` unloads the job and removes its plist.

The allowlist covers hashed Go build files, completed Homebrew downloads,
pnpm metadata, isolated npx installs, Cargo incremental output with a cache
marker, Next.js cache and Turbo cache. Project outputs must be ignored by
Git and contain no tracked files. Project dependencies, worktrees, generic
.cache directories, volumes and images are outside the cleanup policy.
Open files are checked with lsof. This is a snapshot, so avoid running cleanup
during active builds. Directory age includes all descendants. Shared APFS
blocks and concurrent disk activity can change the actual space recovered.

Run tests with `cd tools/cachecare && /usr/bin/python3 -B -m unittest -v`.
