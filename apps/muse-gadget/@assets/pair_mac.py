"""Pair this Mac as the Paperclip Muse Gadget and write pairing.json. Never touches the server.

Same flow as the SDK's own musegadget.pair.pair() (pinned fbfe3b0), with rjohnt's CoreBluetooth
helper (name-only advertising) in place of BlueZ. It does NOT start the Muse session afterwards:
a session would rotate the tokens, and only the copy given to the server may be used.
"""
import logging, os, shutil, signal, sys, threading, time
from pathlib import Path

base = Path(sys.argv[1]).resolve()
check_only = "--check" in sys.argv
timeout_s = 600
state, out = base / "state", base / "out"
for var in ("MUSEGADGET_GADGET_NODE_ID", "MUSEGADGET_CUSTOM_SERVER_HOSTS", "MUSEGADGET_SDK_TOKEN"):
    os.environ.pop(var, None)
os.environ["MUSEGADGET_STATE_DIR"] = str(state)
import certifi
os.environ["SSL_CERT_FILE"] = certifi.where()
sys.path.insert(0, str(base / "src/muse-gadget-macos/src"))

from musegadget import __version__, config, identity, network, tls
from musegadget.ble_setup import SetupController
from musegadget.pair import _verify_and_save
from musegadget.pairing import PairingSession
from muse_mac.transport import MacTransport

logging.disable(logging.CRITICAL)  # upstream logs can carry account identifiers
exe = base / "app/Muse Mac Gadget.app/Contents/MacOS/MuseMacPeripheral"
if not exe.is_file():
    sys.exit("helper app missing")
if (state / "pairing.json").exists() or (out / "pairing.json").exists():
    sys.exit("a pairing.json already exists in state/ or out/; move it away first")
tls.client_context()
token = config.sdk_token()
if not token:
    sys.exit("state/sdk_token missing")
ident = identity.load_or_create()


class CurrentNetwork:
    is_online = staticmethod(network.is_online)

    @staticmethod
    def current_connection_entry():
        return {"ssid": "Use current connection", "rssi": -40, "secure": False}


pairing = PairingSession(node_id=ident.setup_node_id, device_id=ident.device_id, mac=ident.mac,
                         firmware_version=__version__, sdk_token=token)
completed, stop = threading.Event(), threading.Event()
controller = None


def on_state(event):
    kind = event.get("event")
    if kind in ("bluetooth", "advertising", "subscribed", "disconnected", "error", "stopped"):
        print(f"[{time.strftime('%H:%M:%S')}] helper: {kind} {event.get('state') or event.get('code') or ''}", flush=True)
    if kind == "error" or (kind == "stopped" and not completed.is_set()):
        stop.set()


transport = MacTransport(exe, ident.ble_name, lambda p: controller.on_write(p),
                         lambda: controller.on_disconnect(), on_state, advertisement="name-only")


def on_complete():
    completed.set()
    threading.Timer(2, transport.stop).start()  # let auth_ok reach the phone


controller = SetupController(
    pairing=pairing, identity=ident, version=__version__, transport=transport, network=CurrentNetwork(),
    provision=lambda creds, commit: _verify_and_save(creds, commit, token, ident.setup_node_id),
    on_complete=on_complete)

if check_only:
    print("check ok: imports, trust store, identity, token and helper path are fine; nothing started")
    sys.exit(0)

signal.signal(signal.SIGINT, lambda *_: stop.set())
signal.signal(signal.SIGTERM, lambda *_: stop.set())
controller.start()
transport.start()
print(f"Advertising for up to {timeout_s} s. In Muse: Settings > Devices > Add Device > {ident.ble_name}"
      " (Developer mode on), then pick 'Use current connection'.", flush=True)
deadline = time.time() + timeout_s
while not (completed.is_set() or stop.is_set()) and time.time() < deadline:
    time.sleep(0.25)
if completed.is_set():
    time.sleep(3)
controller.stop()
transport.stop()
saved = config.load_json(config.PAIRING_FILE)
if not completed.is_set() or not saved or config.pairing_problem(saved):
    sys.exit("NOT paired (window closed, helper error, or interrupted). Nothing written to out/.")
out.mkdir(mode=0o700, exist_ok=True)
os.chmod(out, 0o700)
dest = out / "pairing.json"
shutil.copyfile(state / "pairing.json", dest)
os.chmod(dest, 0o600)
print("PAIRED. out/pairing.json written; keys:", sorted(saved), flush=True)
