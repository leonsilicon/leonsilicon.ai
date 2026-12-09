# @-apps/grok-box-browser

The scripts that run in Leon's Grok Bot cloud computer (the "Grok box") to give each Linear task its own Chrome, signed in with the logins Grok Bot's browser has. The Paperclip agent drives it page by page through the [Paperclip plugin](../paperclip-plugin-leon/README.md)'s `grok_box_browser` tools, with no Grok Bot run per action: the plugin sends each action to the broker, which carries it out in Chrome over the DevTools protocol.

```text
Paperclip host                                   Grok Bot cloud computer ("Grok box")
plugin tools ─▶ 127.0.0.1:19400 ─ tailscale nc ─▶ grok-box:9400 (tailscale serve)
                                                   └▶ broker 127.0.0.1:9400
                                                       ├▶ Chrome leon-532 (:9401, display :100)
                                                       └▶ Chrome leon-540 (:9402, display :101)
```

| File                               | What it is                                                                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [`box/up.sh`](box/up.sh)           | Installs pinned userspace Tailscale, joins the tailnet as `grok-box`, publishes port 9400 with `tailscale serve` and starts the broker. Safe to rerun. |
| [`box/broker.mjs`](box/broker.mjs) | The broker: Node 22+ or Bun, no dependencies.                                                                                                          |

This repository is public, so the box downloads both files straight from it, pinned to a commit and checked against their SHA-256 hashes.

## How it works

- **One Chrome per task.** A turn in an AutoLinear issue channel (`leon-532-…`) gets the Chrome for `LEON-532`. Elsewhere a turn gets one per Slack conversation. Other runs can pass a stable `task`.
- **Signed in from the start.** Grok Bot keeps the cookies its browser loads into every new Chrome in `/home/box/sand-data/chrome-cookie-seed.json`. The broker copies them into a task's new profile once, with `Storage.setCookies`. Logins made later in a task's Chrome stay in that task's profile and never touch Grok Bot's file. Grok Bot's own browsers are unaffected.
- **Lifetime.** A Chrome closes after 30 idle minutes. The agent can reconnect using the same DevTools URL, and the broker reopens Chrome with the task's existing profile. This also works after the broker restarts with its state directory intact. Every hour the plugin asks Linear which tasks are done or canceled and retires them. A retired profile is deleted 7 days later, and any profile unused for 30 days goes too. At most 6 Chrome slots are available, including browsers starting or exiting. When all slots are occupied, the broker can reclaim the longest-idle Chrome after it exits. If none is idle, it refuses the request.
- **Reaching the box.** The Paperclip container has no tailnet route of its own, so the plugin's loopback forwarder carries each connection with `tailscale nc` over the userspace Tailscale the [Orca device](../orca-device/README.md) already runs. The broker listens on loopback in the box, and `tailscale serve` publishes its port to the tailnet. Chrome's DevTools port only accepts a loopback Host, which both ends keep.
- **The broker** starts Xvfb and Chrome per task on ports 9401 and up, outside the 9222 + display range Grok Bot's own Chromes use. It runs the plugin's browser actions itself, over a loopback DevTools connection, and keeps each result for the plugin to collect. For a client that speaks DevTools itself (`grok_box_browser_session`), it proxies DevTools HTTP and WebSocket traffic under a random per-session path (`/s/<secret>/…`), rewriting Chrome's discovery answers to point back through it.

## Sign in to a new site

The agent asks Grok Bot with `grok_bot_send`, which has the primary Grok Bot create a new task bot for the request (never a sign-in in the primary bot's own chat). The task bot opens the exact sign-in page and uses Vault or the existing 1Password connection. When 1Password asks for approval, the request reaches Leon in Zami, which opens it in the 1Password app ([grokbot22zami](../../packages/ai/leonsilicon/services/grokbot22zami/README.md)). After the task bot verifies sign-in, start a fresh broker profile to pick up the shared session. Profiles that already copied the cookie seed keep their own sign-in state.

## Security

Anything that reaches a task's DevTools endpoint controls a browser holding Leon's logins. Layers:

1. **Tailnet policy.** The box is `tag:grok-box`. Only `tag:paperclip-host` may reach it, and only on `tcp:9400`. Nothing grants `tag:grok-box` any access, so a compromised box reaches nothing else on the tailnet.
2. **Bearer token.** The broker's session API needs `GROK_BOX_BROWSER_TOKEN`, kept in the plugin's env file and in the box's `token` file (mode 600).
3. **DevTools secret paths.** Direct DevTools URLs use a 144-bit secret that expires when Chrome stops. The plugin requests a separate 144-bit reconnect secret through the authenticated session API. The broker keeps it in its private state file and revokes it when the session is explicitly stopped, retired, or its profile is removed.

Every Grok bot shares the box, and its processes can already read Grok Bot's cookie file, so the box itself is the trust boundary: the broker adds no access there that a bot doesn't already have.

## Setup

### Tailnet

In the policy file:

```json
"tagOwners": { "tag:grok-box": ["autogroup:admin"] },
"grants": [{ "src": ["tag:paperclip-host"], "dst": ["tag:grok-box"], "ip": ["tcp:9400"] }],
"tests": [
  { "src": "tag:paperclip-host", "accept": ["tag:grok-box:9400"], "deny": ["tag:grok-box:22"] },
  { "src": "tag:grok-box", "deny": ["tag:paperclip-host:6768"] }
]
```

The [repair Worker](../../packages/ai/leonsilicon/services/grok-box-repair/README.md) can create a one-time, pre-approved auth key tagged `tag:grok-box` after it verifies the box is off the tailnet or unregistered.

### The Grok box

The setup command, sent by the box keeper in [beeperd](../beeperd/internal/grokrelay/README.md) or by the repair Worker, is pinned to a commit of this repository and to the SHA-256 hashes of `box/up.sh` and `box/broker.mjs`. It downloads both from `raw.githubusercontent.com/leonsilicon/leonsilicon.ai/<commit>/apps/grok-box-browser/box`, verifies them, installs the credentials in mode-600 files and runs `up.sh`. `up.sh` installs pinned Tailscale, joins as `grok-box` when given a one-time key, removes the key file, publishes TCP port 9400 with `tailscale serve` and starts the broker. Profiles, Tailscale state and logs live under `/workspace/paperclip-browsers` (`GBB_HOME`).

The box keeper takes the pin from a sparse checkout of this repository on the Paperclip host, `$PAPERCLIP_HOME/grok-box-source`: its `HEAD` is the commit, and its `apps/grok-box-browser/box` holds the files it hashes. The repair Worker takes it from `GROK_BOX_RELEASE_JSON` (`commit`, `upSha256`, `brokerSha256`).

The broker independently checks the two script hashes when it starts. It posts a heartbeat immediately and every 20 seconds to the repair Worker while the process is running. The heartbeat carries only the release proof, local broker health and Tailscale connection state.

**When Grok Bot pauses the box**, the plugin can wake it before opening a session and while a DevTools connection is actively in use. After a failed browser call, the plugin sends its current local health result to the Worker. The Worker wakes the sandbox, gives it up to 30 seconds for a fresh heartbeat and checks again before sending setup. Browser sessions retain their own tailnet forwarder.

### When the sandbox is frozen

Grok Bot hibernates the sandbox every two and a half minutes unless one of its bots is running, and leaves it frozen until somebody asks for it (`EnsureSandBox`, which the plugin and the keeper call). Measured on 2026-12-08: a hibernation begins every 150 seconds, the sandbox stops about 7 seconds later, and a wake request made in the meantime waits at Grok Bot and resumes it at the first moment. With a wake every 2 seconds the sandbox was frozen for 3 to 12 seconds (longer with a Chrome running). With one every 10 seconds or less often, for 8 to 38 seconds. Nothing in the box can prevent the freeze, so the box is built to lose nothing to it:

- **Actions run in the box.** The plugin sends an action under an ID it chooses, and the broker runs it over a loopback DevTools connection and keeps the result for 10 minutes. A freeze stops Chrome and the broker together and both go on at the thaw, so an action is never cut in half. A request with a known ID returns that action's state and starts nothing, so the plugin sends it again whenever an answer is lost. A task's actions run one at a time, in the order they arrived.
- **The broker replaces tailscaled after every thaw.** A one-second timer whose clock is more than five seconds ahead means a thaw. A freeze leaves the connections tailscaled held dead, and it took a median 83 seconds (90th percentile 109) to notice: the broker stops it, starts it with the same arguments as `up.sh` and waits for it to come online, which takes 1.5 to 3.5 seconds. It also starts tailscaled whenever it has been gone for 15 seconds, and publishes the port with `tailscale serve` after each start.
- **A caller's silence replaces it too.** Nothing the box can ask from inside tells whether others still reach it. On 2026-12-08 a broker that kept tailscaled whenever a peer answered `tailscale ping` left the box out of everyone's reach for 15 minutes: the answer to a ping comes back over the connection the ping opened, so it says nothing about the way in. Only a call that arrives proves it. So while the plugin uses the browser it says every 2 seconds that its next call is due within 10 (`POST /v1/hold`), and the broker replaces tailscaled when that call does not come: at most once a minute, three times for a caller that stays silent, and not within 30 seconds of the last start. That covers a freeze too short to see, and a tailscaled that failed without one. `GET /health` reports `thaws`, `silences`, `tailscaledStarts`, `lastStartMs` and `held` (a caller is being waited for).
- **Chrome's own connections are closed after every thaw.** A freeze kills the connections Chrome holds to the sites it has open, and Chrome cannot tell: its next request on one waits ten seconds where the site speaks HTTP/2, and for as long as TCP keeps trying where it does not. On 2026-12-08 the first page load after each thaw took 10.1 s for the site in use and 0.2 s for a site never visited. DevTools has no command that drops connections, so every Chrome browses through a proxy in the broker on loopback (`GBB_PROXY_PORT`, 9399; `0` for none). Chrome's connection to it lives through a freeze, and at each thaw the broker closes them all, so Chrome opens new ones at its next request and makes again what was on its way. The proxy decrypts nothing: an HTTPS site is a tunnel of bytes. A page load that the closing cut is made once more. No Chrome is sent through the proxy before it has carried a test tunnel (`proxy ready` in the log, `proxied` in `/health`); without it the Chromes browse directly, as before. Chrome does not use HTTP/3 through a proxy.
- **A click is checked in the page.** On 2026-12-08 a click sent in the instant after a thaw was accepted by Chrome and did nothing: the page had one element fewer than the clicks answered. Before a click the broker now puts listeners on the page that count the trusted `mousedown`, `mouseup` and `click` events, and reads them after Chrome has answered. When no part of the click arrived, it waits 100 ms, reads again, and sends the click once more (only the release, when the press did arrive). It never repeats a click the page may have had: not on a disabled control, not when a `click` event was seen, and not when Chrome's own `navigator.userActivation` says the page had input, which a page cannot hide by stopping the events. A repeat is logged as `click did not reach the page and was sent again` with what the page saw before and after; the agent's answer is the same as for any click.
- **A freeze is a pause, not an outage.** A call that cannot finish in the Tool Gateway's 10 seconds answers `pending`, and the same call made again continues it ([paperclip-plugin-leon](../paperclip-plugin-leon/README.md#through-the-sandboxs-freezes)). The keeper in beeperd asks several times over more than a minute before it calls the box down, before it sends a repair and when it checks one.
- **`up.sh` replaces an older broker.** `/health` carries `build`, the start of the running `broker.mjs`'s SHA-256. When it differs from the file on disk, `up.sh` stops the broker and starts the new one. Its Chromes close, and their profiles stay. The keeper in beeperd sends that setup by itself: every 10 minutes it compares the `build` the box names with the `broker.mjs` of the checkout it pins, and when they differ it asks the idle primary `Grok Bot` to run the setup, at most three times per build and an hour apart. So a new broker reaches the box once that checkout is moved to the commit that has it.

### When Chrome ends by itself

Until broker 1.6.2 every Chrome in the box ended in the same instant, nine times from 2026-11-29 to 2026-12-09. The cause, read from Chrome's own last words on 2026-12-08 and reproduced in a container: Chrome aborts (`FATAL:dbus/bus.cc] D-Bus connection was disconnected. Aborting.`, signal `SIGTRAP`) when a D-Bus bus it is connected to goes away, and the session bus in the box belongs to the sandbox's desktop, which the provider restarts (`supervise-exec-daemon`, `stop-window --park` ran within a second each time, often just after a thaw). The broker now starts Chrome with `DBUS_SESSION_BUS_ADDRESS=disabled:` and `DBUS_SYSTEM_BUS_ADDRESS=disabled:`: a Chrome that never connected to a bus has none to lose. Chrome needs no bus here (`--password-store=basic` keeps cookies off the keyring).

A Chrome can still end for another reason. The broker starts a new one for the task's next action with the same profile, so logins are kept and the tabs are gone. That action's result says so, once: in `notice` beside the result, or at the start of `error` when the action could not be carried out, as with a tab ID from before. The same is said after every stop the task's caller did not ask for: 30 idle minutes, a slot given to another task, and a broker that was stopped or replaced by a new build. A new broker also says it to each task the one before it used in its last two minutes. The broker's log keeps what may tell why a Chrome ended (`chrome ended by itself`): the exit code and signal of Chrome and of its X display, the last lines Chrome wrote to stderr (`said`; each slot's Chrome writes to `logs/chrome-<slot>.log`, kept up to 1 MB and one file before it), the memory left, and the programs started in the last two minutes.

An element Chrome no longer has, as after a page that loaded again, is answered with "The element is no longer on the page or is not shown. Take a fresh snapshot."

**After the box restarts**, the Worker can prefix setup to an outgoing Grok task or request setup from the idle primary `Grok Bot` within its send budget. It checks the broker again five minutes after a confirmed repair send. After two failed verifications, the agent asks Leon to investigate and uses another browser path for the current work.

The plugin's settings (`GROK_BOX_BROWSER_TOKEN`, host, ports, Tailscale binary and socket, repair and wake URLs) are in the [Paperclip plugin's README](../paperclip-plugin-leon/README.md).

## Broker API

`GET /health` needs no token. Everything else needs `Authorization: Bearer <token>`.

| Request                                                  | Does                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/sessions {task}`                               | Starts or reuses the task's Chrome and returns `ws` and `http`. The plugin passes `reconnect: true` to also get `reconnect_ws`.                                                                                                                                                                                                                                                                                                             |
| `POST /v1/sessions/<task>/actions {id, action, wait_ms}` | Runs the browser action in the task's Chrome, starting the Chrome if needed, once per `id` (8 to 64 letters, digits, hyphens or underscores). Waits up to `wait_ms` (25 seconds at most) and returns `{state: "running"}` or `{state: "done", outcome}`, where `outcome` is `{ok: true, …}` or `{ok: false, error}`. Sent again with the same `id`, it returns that action's state. An action Chrome must not be given is refused with 400. |
| `POST /v1/sessions/<task>/release`                       | The agent is done for now; the Chrome stays until 30 idle minutes                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /v1/sessions/<task>/retire`                        | Stops the Chrome; its profile is deleted 7 days later unless the task is used again                                                                                                                                                                                                                                                                                                                                                         |
| `DELETE /v1/sessions/<task>`                             | Stops the Chrome now, keeping the profile                                                                                                                                                                                                                                                                                                                                                                                                   |
| `GET /v1/sessions`                                       | Every task with a profile: running, last used, seeded, retired                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /v1/hold {for_ms}`                                 | The caller's next call is due within `for_ms` (60 seconds at most): tailscaled is replaced if it does not come. `0`: the caller is leaving.                                                                                                                                                                                                                                                                                                 |

Settings are environment variables: `GBB_HOME`, `GBB_PORT`, `GBB_MAX_BROWSERS`, `GBB_IDLE_MINUTES`, `GBB_RETAIN_DAYS`, `GBB_UNUSED_DAYS`, `GBB_COOKIE_SEED`, `GBB_CHROME`, `GBB_XVFB`, `GBB_HEADLESS`, `GBB_DISPLAY_BASE`, `GBB_CDP_BASE`, `GBB_PROXY_PORT`, `GBB_TOKEN_FILE`.

## Test

`node --test apps/grok-box-browser/__tests__/*.test.mjs`, part of the root `test` task in CI. The broker tests use a stand-in Chrome. To try the broker against a real one on a Mac, run it with `GBB_HEADLESS=1` and `GBB_CHROME` pointing at Chrome's binary.
