# Changelog

All notable changes to **cc-yeelight** are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] — 2026-05-28

### Changed (breaking)

- **Breath pulses preserve the bar's current color/temperature by default.** A
  warm-white desk lamp now dims and brightens at its current CT instead of
  jumping to RGB orange/green. Set `preserveColor: false` on any event profile
  (`notification`, `stop`, `focused.softPulse`) to opt back into a colored
  pulse using the configured RGB `color`.
- **Back-light (BG) channel removed entirely.** The bar no longer shows
  solid red/green/white for `needInput`/`working`/`done`. All `bg_*` RPC
  methods, the BG state file, the `CC_YEELIGHT_BG_STATE` env var, and the
  `SessionStart` hook binding are gone.
- `cc-yeelight install-hooks` now registers **four** events instead of five.
  Existing users should re-run `install-hooks` to prune the stale
  `SessionStart` binding from `~/.claude/settings.json` (an automatic backup
  is written first).
- `cc-yeelight state` and the state-restore snapshot file are now a flat
  front-light-only object (no more `{ front, bg }` wrapper).

### Removed

- `focused.needInput`, `focused.working`, `focused.done` config keys.
  Legacy configs that still contain them are silently ignored.
- `bgSolid`, `restoreBgState`, `ensureBgStateSaved`, `sessionStartCmd`
  internals.

### Migration

```sh
npm install -g cc-yeelight@0.3.0
cc-yeelight install-hooks         # prune the stale SessionStart binding
```

Your existing `~/.config/cc-yeelight/config.json` keeps working unchanged.
Pre-0.3 keys are ignored; the deep-merge gives every profile
`preserveColor: true` automatically.

## [0.2.0] — 2026-05-28

### Added

- **Finite-breath notifications.** `notification`, `stop`, and
  `focused.softPulse` profiles now accept a `breaths` count (default `1`).
  After the count completes, a detached worker restores the bar to its
  prior state — color temperature, brightness, and color mode all
  preserved. `breaths: 0` keeps the old infinite-pulse behavior.
- **`cc-yeelight config` CLI.** `list` / `get` / `set` / `unset` / `path`
  subcommands with dotted keys. Hex (`0xRRGGBB`, `#RRGGBB`), numbers,
  booleans, and `null` are parsed automatically.

## [0.1.1] — 2026-05-27

### Changed

- README now documents all three install paths: npm registry, `npx`, and
  GitHub.

## [0.1.0] — 2026-05-27

### Added

- Initial release. Claude Code hooks (`Notification`, `Stop`,
  `UserPromptSubmit`, `SessionStart`, `SessionEnd`) wired to a Yeelight
  Screen Light Bar over the LAN JSON-RPC protocol. macOS-only terminal
  focus detection. Two-channel pulse + solid colors. SSDP discovery.
  Self-installing hooks into `~/.claude/settings.json`.

[0.3.0]: https://github.com/yaroslavkrutiak/cc-yeelight/releases/tag/v0.3.0
[0.2.0]: https://github.com/yaroslavkrutiak/cc-yeelight/releases/tag/v0.2.0
[0.1.1]: https://github.com/yaroslavkrutiak/cc-yeelight/releases/tag/v0.1.1
[0.1.0]: https://github.com/yaroslavkrutiak/cc-yeelight/releases/tag/v0.1.0
