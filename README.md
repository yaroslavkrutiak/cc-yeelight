# cc-yeelight

Turn your **Yeelight Screen Light Bar** into a focus-aware status indicator for **Claude Code**.

- When you're **looking at the terminal**, the bar's **back light** changes color to show Claude's state:
  - 🔴 **red** — Claude needs your input
  - 🟢 **green** — Claude is working
  - ⚪ **white** — Claude finished
- When you're **looking somewhere else**, the bar's **front light** does a soft breathing pulse to catch your eye.
- When you reply, the breathing stops and the bar returns to your previous state.

All over the local network using Yeelight's published LAN protocol. No cloud, no Mi Home runtime, no polling.

---

## Requirements

- A Yeelight Screen Light Bar with two channels (front + ambient). Tested on the **Pro** model — `yeelink.light.lamp15`. Other Yeelight WiFi devices with `bg_*` methods should work too; single-channel bars will pulse the only light they have.
- **LAN Control enabled** on the bar (toggle in the Yeelight app — see [Setup](#setup)).
- **Node.js ≥ 18** on the machine running Claude Code.
- **Claude Code** ≥ the version that supports hooks (`Notification`, `Stop`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`).
- **macOS** for focus detection. On Linux/Windows the tool still works — it just always behaves as "unfocused" (i.e., pulses the front bar) since `lsappinfo`/`osascript` aren't available.

---

## Install

From the npm registry (recommended):

```sh
npm install -g cc-yeelight
```

Or one-shot via `npx` (no global install — useful for trying it):

```sh
npx -y cc-yeelight discover
```

Or install straight from GitHub if you want the bleeding edge:

```sh
npm install -g github:yaroslavkrutiak/cc-yeelight
```

Verify:

```sh
cc-yeelight --version
```

---

## Setup

### 1. Enable LAN Control on the bar

1. Open the **Yeelight** app (Mi Home works but the Yeelight app is more reliable for this).
2. Pair the bar / open it from your device list.
3. Open the bar's settings (three-dot / gear icon).
4. Toggle **LAN Control** to **ON**.
5. Repeat for the ambient back-light entity if it appears as a separate device.

### 2. Create a config

```sh
cc-yeelight init
```

This writes `~/.config/cc-yeelight/config.json` (or `$XDG_CONFIG_HOME/cc-yeelight/config.json`) with all defaults except `host`, which is `null`.

### 3. Find your bar's IP

```sh
cc-yeelight discover
```

The bar must be on the same network as your machine for SSDP multicast to reach it. Output looks like:

```json
[
  {
    "address": "192.168.1.42:55443",
    "id": "0x000000001234abcd",
    "model": "lamp15",
    "name": "Screen Bar"
  }
]
```

### 4. Set the host in config

Open `~/.config/cc-yeelight/config.json` and set `"host"` to the IP (without the port):

```json
{ "host": "192.168.1.42", "port": 55443, ... }
```

### 5. Verify it works

```sh
cc-yeelight test
```

You should see the back light cycle **red → green → white** (2s each), then the front bar will softly pulse amber for 4s, then the bar restores its prior state. The command also prints `State before` and `State after`; they should match.

### 6. Install the hooks

```sh
cc-yeelight install-hooks
```

This merges five hook entries into `~/.claude/settings.json` (backing up the existing file first):

| Hook event | Command | Effect |
|---|---|---|
| `Notification` | `cc-yeelight notify` | needs your input |
| `Stop` | `cc-yeelight stop-event` | turn finished |
| `UserPromptSubmit` | `cc-yeelight working` | you replied → working |
| `SessionStart` | `cc-yeelight session-start` | snapshot BG state |
| `SessionEnd` | `cc-yeelight session-end` | restore BG + front |

Existing hooks in your settings (e.g. status-line, formatter, other plugins) are left untouched.

To remove the hooks later:

```sh
cc-yeelight uninstall-hooks
```

---

## How it behaves

### Focused (your terminal is the frontmost app)

| Event | Back light | Front light |
|---|---|---|
| You typed a message | **green** solid | restored to prior state |
| Claude wants input | **red** solid | soft amber pulse (gentle, 25–55% range) |
| Claude finished | **white** solid | restored to prior state |

### Unfocused (you're in another app / away)

| Event | Back light | Front light |
|---|---|---|
| You typed a message | unchanged | restored to prior state |
| Claude wants input | unchanged | **amber** breathing (20–90%) |
| Claude finished | unchanged | **green** breathing (20–90%) |

Focus is checked **per event** — switching apps mid-turn is handled correctly on the next event.

Each front-bar pulse defaults to **a single breath**, then auto-restores the bar to its prior state (color temperature, brightness, color mode). Tune the count per event with `cc-yeelight config set notification.breaths N` (or `stop.breaths`, `focused.softPulse.breaths`). Use `0` for an infinite pulse that only stops on the next event.

### State restoration

The bar's pre-session state (both front and back) is snapshotted on `SessionStart` and restored on `SessionEnd`. Each pulse also snapshots the front state before changing it, then a detached worker explicitly restores `set_ct_abx`/`set_rgb`/`set_bright` after the breath count completes — so color temperature is preserved exactly across notifications.

---

## Configuration reference

`~/.config/cc-yeelight/config.json`:

```json
{
  "host": "192.168.1.42",
  "port": 55443,
  "notification": {
    "color": 16753920,
    "minBright": 20,
    "maxBright": 90,
    "durationMs": 1500,
    "breaths": 1
  },
  "stop": {
    "color": 65280,
    "minBright": 20,
    "maxBright": 90,
    "durationMs": 1000,
    "breaths": 1
  },
  "focused": {
    "softPulse": {
      "color": 16753920,
      "minBright": 25,
      "maxBright": 55,
      "durationMs": 2000,
      "breaths": 1
    },
    "needInput": { "color": 16711680, "bright": 50 },
    "working":   { "color": 65280,    "bright": 50 },
    "done":      { "color": 16777215, "bright": 50 }
  }
}
```

### `breaths`

The number of breath cycles each pulse plays before the front bar auto-restores to its prior state (CT, brightness, color mode all preserved).

- `breaths: 1` (default) — single breath, ~`durationMs × 2` long, then back to normal.
- `breaths: 0` — infinite, keeps breathing until the next event cancels it (`UserPromptSubmit` for Notification pulses, manual `cc-yeelight cancel` otherwise).
- `breaths: N` — N full breath cycles, then restore.

The restore happens via a detached background process, so the hook itself returns within ~1.5s — Claude is not blocked.

### Editing config from the CLI

You can edit any value without opening the file:

```sh
cc-yeelight config list
cc-yeelight config get focused.needInput.color
cc-yeelight config set notification.breaths 3
cc-yeelight config set focused.softPulse.color 0xff8800
cc-yeelight config set focused.needInput.color "#ff0033"
cc-yeelight config unset focused.done
cc-yeelight config path
```

Hex (`0xRRGGBB` or `#RRGGBB`), numbers, `true`/`false`, and `null` are all parsed automatically.

`color` is a 24-bit RGB integer. Some helpful values:

| Color | Hex | Decimal |
|---|---|---|
| Red | `0xFF0000` | `16711680` |
| Orange | `0xFFA500` | `16753920` |
| Yellow | `0xFFFF00` | `16776960` |
| Green | `0x00FF00` | `65280` |
| Blue | `0x0000FF` | `255` |
| Cyan | `0x00FFFF` | `65535` |
| Purple | `0x800080` | `8388736` |
| White | `0xFFFFFF` | `16777215` |

`bright` / `minBright` / `maxBright` are **1–100**. `0` is not legal in Yeelight color flow; the bar would treat it as "no brightness change".

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `CC_YEELIGHT_CONFIG` | `$XDG_CONFIG_HOME/cc-yeelight/config.json` | Override config file path |
| `CC_YEELIGHT_HOST` | (from config) | Override bar IP |
| `CC_YEELIGHT_PORT` | `55443` | Override bar TCP port |
| `CC_YEELIGHT_FRONT_STATE` | `$TMPDIR/cc-yeelight-front.json` | Override front-state file |
| `CC_YEELIGHT_BG_STATE` | `$TMPDIR/cc-yeelight-bg.json` | Override BG-state file |

---

## Command reference

```text
Setup:
  init                              Create config at ~/.config/cc-yeelight/config.json
  discover                          SSDP scan for Yeelight devices on the LAN
  install-hooks                     Wire into ~/.claude/settings.json
  uninstall-hooks                   Remove cc-yeelight entries from ~/.claude/settings.json

Configuration:
  config list                       Print full config
  config get <dotted.key>           Print a single value
  config set <dotted.key> <value>   Update a value (hex colors accepted)
  config unset <dotted.key>         Remove a value
  config path                       Print the config file path

Diagnostics:
  state                             Print front + bg state of the bar
  focus                             Print terminal-focus detection result
  test                              Cycle BG colors + soft pulse, then restore

Hook commands (also invokable manually):
  notify                            Notification event (Claude needs your input)
  stop-event                        Stop event (Claude finished a turn)
  working                           UserPromptSubmit event (you replied)
  session-start                     SessionStart event (snapshot BG state)
  session-end                       SessionEnd event (restore BG + front)
  cancel                            Manual: stop everything, restore both channels
```

---

## Troubleshooting

**`No host configured`**
Run `cc-yeelight init`, then `cc-yeelight discover` to find the IP, then edit `~/.config/cc-yeelight/config.json` and paste it into `host`.

**`Yeelight timeout`**
Either the bar isn't reachable from your machine or LAN Control is disabled. Check:
- Your machine and the bar are on the same subnet.
- The bar is powered on.
- LAN Control is **ON** in the Yeelight app (it gets reset after some firmware updates).
- Your firewall isn't blocking outbound TCP/55443.

Quick reachability test: `nc -z -w 2 <bar-ip> 55443 && echo OK || echo unreachable`.

**`cc-yeelight discover` returns nothing**
SSDP multicast doesn't cross subnets. Make sure you're on the same Wi-Fi/SSID/VLAN as the bar. If you are and it still returns nothing, try a wired connection or another machine on the same network — some routers' "AP isolation" blocks multicast between clients. If you already know the bar's IP, you can skip discovery entirely.

**Bar starts breathing but never stops**
Run `cc-yeelight cancel` to clear it manually. If it happens repeatedly, your `~/.claude/settings.json` may have old hooks pointing at an absolute path from a previous install — run `cc-yeelight uninstall-hooks` then `cc-yeelight install-hooks` to refresh them.

**Back light didn't change color, only front did**
Your bar may not be a two-channel model, or the ambient entity isn't paired. `cc-yeelight state` will show `"bg.power"` — if it's missing or always `"off"` even after `cc-yeelight test`, your bar likely doesn't expose the `bg_*` methods. The front-pulse fallback still works for everything.

**Focus detection always says `false`**
Either you're not on macOS, or `$TERM_PROGRAM` isn't being set by your terminal. Run `cc-yeelight focus` to see what's detected — if `term_program` is `<unset>`, your terminal isn't exporting it. tmux's `default-terminal` setting sometimes overwrites it; ensure your `.tmux.conf` does **not** clobber `$TERM_PROGRAM`.

---

## How it talks to the bar

The Yeelight LAN protocol is a newline-delimited JSON-RPC over TCP/55443. Each request looks like:

```json
{"id":1,"method":"set_bright","params":[50,"smooth",500]}
```

cc-yeelight uses these methods:

- `get_prop` — read current state (front + bg in one call)
- `set_power`, `set_rgb`, `set_ct_abx`, `set_hsv`, `set_bright` — restore front state
- `bg_set_power`, `bg_set_rgb`, `bg_set_bright`, `bg_set_ct_abx`, `bg_set_hsv` — control the back light
- `start_cf` / `stop_cf` — color flow (front breathing)
- `bg_stop_cf` — stop any back-light flow

Discovery uses SSDP on UDP multicast 239.255.255.250:1982 (note: 1982, not the standard 1900) with `ST: wifi_bulb`.

Reference: [Yeelight Inter-Operation Spec](https://www.yeelight.com/download/Yeelight_Inter-Operation_Spec.pdf).

---

## Uninstall

```sh
cc-yeelight uninstall-hooks
npm uninstall -g cc-yeelight
rm -rf ~/.config/cc-yeelight
```

---

## License

MIT — see [LICENSE](./LICENSE).
