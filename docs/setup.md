# Setting up the Tuya plugin

This is the setup a real user goes through. Everything is done from the Doimus app
and the browser — there is no Tuya developer project, no `tuya-cli` and no JSON to
edit by hand.

You need a hub that can reach your devices on the LAN, the Smart Life or Tuya app
on a phone, and — for one step — a second screen (a computer, tablet or another
phone) with a browser.

## Step 1 — Connect your Smart Life account

1. In the Doimus app, add the **Tuya** plugin and start its setup. The hub opens a
   page in the browser and begins the link on its own — there is nothing to type.
2. Tap **Open the Smart Life app**. The app opens and asks you to approve the
   connection.
3. If nothing opens, tap **Or use a QR code instead** and scan the code with the
   Smart Life app's **own** scanner: open the app, tap **Me**, then the **scan icon
   at the top right**.

That code is Tuya's device-sharing login string (`tuyaSmart--qrLogin?token=…`). It is
**not a URL**: a phone camera will open nothing, and a phone cannot scan its own
screen. So if you are doing this on the phone itself, use the QR option and:

- open **`http://<hub-ip>/setup`** on a computer,
- type the 6-digit code the page is showing,
- scan the code that appears on the computer with the phone.

Once the app approves it, the hub reads **every device's local key and DP model**
from that session. There is nothing else to pair and no key to paste. The link lasts
about 10 minutes; if it runs out, tap **Try again**.

## Step 2 — Choose a mode

| Mode | What it does |
|---|---|
| **Local + Cloud** (recommended) | Controls devices over the LAN and falls back to the cloud for anything the LAN cannot reach. |
| **Cloud only** | The legacy Tuya IoT project path, with no LAN traffic at all. |

The default is **Local + Cloud**, so the local settings below are visible from the
start.

Both modes need a Tuya IoT project: the account link is where every device's local
key and DP model come from, so the cloud is always in the path.

## Step 3 — Find your devices on the LAN

Tuya's account reports **only each device's WAN address** — a public address, or a
port-forwarded one. It does that for *every* device, the gateway included. So a
device the plugin is supposed to reach locally has to be found on your network
instead, and that is what the **Local LAN** settings are for:

- **LAN subnet to scan** — your network, e.g. `192.168.1`. The plugin sweeps it to
  find each device's local address.
- **Local device addresses** — optional manual overrides for a device the account
  link does not cover, or to pin a LAN address. Account-linked devices are
  provisioned automatically; for a manual device, enter its ID and local key, and
  optionally its address, protocol version, category, switch count, or DP map.

## How this maps to the config form

| Field | Purpose |
|---|---|
| **Connect your Smart Life account** | Starts the account link above. |
| **Name** | The platform's display name. |
| **Mode** | `both` (Local + Cloud, default) or `cloud`. |
| **Local → LAN subnet to scan** | Network the LAN sweep runs over. |
| **Local → Rediscover interval** | How often hybrid mode re-scans the LAN; `0` disables repeat scans. |
| **Local → Local device addresses** | Advanced manual device overrides; account-linked devices are provisioned automatically. |
| **Device Override Configs** | Advanced: remap DP codes and values, change DP metadata, or hide a device. |
| **Tuya API endpoint override** | Advanced regional endpoint override; normally derived from country code. |
| **Home IDs to include** | Advanced optional list; empty imports all Tuya homes. |
| **State refresh / energy polling intervals** | Advanced refresh cadence in seconds / milliseconds. |
| **Camera timing budgets** | Advanced stream boot delay, battery wake budget, and P2P LAN scan budget in milliseconds. |
| **Enable Debug Logging** | Verbose logs. |

`Project Type`, `Access ID`, and `Access Secret` are always required. **Smart Home**
projects also require `Country Code`, `Account email`, and `Account password`; the
`App` and `Tuya User Code` fields appear only for that project type.

## What this still needs from the hub or the app

The config form can express fields, not actions, so two things cannot live in the
schema and have to come from elsewhere:

1. **A "find my devices on the LAN" control.** The scan already exists as plugin
   actions — `tuya.local.provision` (harvest keys from the account and sweep the
   LAN) and `tuya.local.start` (run the local layer, reporting the host sweep) —
   and they report what they found, including which LAN hosts answered and which
   device each matched. But the plugin cannot write the result back into
   `options.local.devices`, and the config form cannot invoke an action. For the
   pinned list to be a true output, the app (or the hub) needs to expose that
   control and persist the matched addresses.
2. **A place to run it from the setup surface.** The hub's setup page starts the
   account link and shows the hand-off and QR (`doimus.setup` supports
   `start_action`, `status_action`, `prompt`, `param`, `param_label`, `app_name`,
   `app_schemes`, `steps`), so the LAN scan has to be surfaced on the plugin's own
   page in the app.

Two more honest notes:

- **Cameras stay on the cloud.** Battery cameras and the peephole are reached in the
  account by a public/forwarded address, so they are not LAN-reachable and keep
  using the cloud path in either mode.
- **A Tuya IoT project is required in both modes.** It is what authorises the
  account link the plugin reads local keys and DP models from, so there is no
  cloud-credential-free configuration.
