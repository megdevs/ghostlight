"""Local, user-directed model chat. Run python server.py or python server.py --live."""
import argparse
import ctypes
from ctypes import wintypes
import hmac
import secrets
import shutil
import subprocess
import sys
import tempfile
from threading import Lock
import json
import os
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from urllib.parse import parse_qs, urlsplit

# A PyInstaller build unpacks the interface files next to the bundled modules.
ROOT = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))
WORKSPACE_LIMIT = 64 * 1024 * 1024
THEMES = ("dark", "light")
MODELS = {"GPT": "codex", "Claude": "claude"}
# Package, sign-in and sign-out commands, and the variable that points each client at
# Ghostlight's own sign-in folder so it stays separate from the user's terminal sign-in.
SUBSCRIPTIONS = {
    "GPT": ("OpenAI.Codex", ("login",), ("logout",), "CODEX_HOME"),
    "Claude": ("Anthropic.ClaudeCode", ("auth", "login"), ("auth", "logout"), "CLAUDE_CONFIG_DIR"),
}
SPEAKERS = (*MODELS, "Gemini")
CONNECT_LOCKS = {name: Lock() for name in SPEAKERS}
GEMINI_MODEL = "gemini-3.5-flash-lite"
GEMINI_CREDENTIAL = "Ghostlight/Gemini"
CRED_TYPE_GENERIC = 1
CRED_PERSIST_LOCAL_MACHINE = 2  # Current user, across sign-in sessions on this PC.
ERROR_NOT_FOUND = 1168
ASSETS = {"/marked.js": ("marked.js", "text/javascript"), "/app.js": ("app.js", "text/javascript"),
          "/style.css": ("style.css", "text/css"), "/ghostlight-icon.png": ("ghostlight-icon.png", "image/png"),
          "/Ghostlight.ico": ("Ghostlight.ico", "image/vnd.microsoft.icon"),
          "/Gloock-Regular.ttf": ("Gloock-Regular.ttf", "font/ttf")}


def validate(turn, current=False):
    if not isinstance(turn, dict) or not isinstance(turn.get("content"), str) or not turn["content"].strip():
        raise ValueError("Each message needs text.")
    if turn.get("role") == "user":
        if not current and "recipients" in turn:
            recipients = turn["recipients"]
            if (isinstance(recipients, list) and recipients
                    and all(name in SPEAKERS for name in recipients)
                    and len(set(recipients)) == len(recipients)):
                return
            raise ValueError("Invalid message recipients.")
        speaker = turn.get("recipient")
    elif not current and turn.get("role") == "assistant":
        speaker = turn.get("author")
    else:
        raise ValueError("Unknown speaker role.")
    if not current and turn["role"] == "user" and speaker == "Both":
        return
    if speaker not in SPEAKERS:
        raise ValueError("Choose GPT, Claude, or Gemini.")


def executable(name):
    tool = MODELS[name]
    if os.name != "nt":
        return shutil.which(tool)
    filename = tool + ".exe"
    found = shutil.which(filename)
    if found:
        return found
    for folder in (Path.home() / ".local/bin", Path(os.environ.get("LOCALAPPDATA", "")) / "Microsoft/WinGet/Links"):
        candidate = folder / filename
        if candidate.is_file():
            return str(candidate)
    return None


def chat_prompt(turn, history):
    name = turn["recipient"]
    return (f"You are {name} in a user-directed group chat. Answer the current message only. "
            "Use the labeled transcript for context. Demo replies are simulated. "
            "Respond with text only.\n" + json.dumps({"history": history, "current": turn["content"]}, ensure_ascii=False))


class WindowsCredential(ctypes.Structure):
    _fields_ = [
        ("Flags", wintypes.DWORD),
        ("Type", wintypes.DWORD),
        ("TargetName", wintypes.LPWSTR),
        ("Comment", wintypes.LPWSTR),
        ("LastWritten", wintypes.FILETIME),
        ("CredentialBlobSize", wintypes.DWORD),
        ("CredentialBlob", ctypes.POINTER(ctypes.c_ubyte)),
        ("Persist", wintypes.DWORD),
        ("AttributeCount", wintypes.DWORD),
        ("Attributes", ctypes.c_void_p),
        ("TargetAlias", wintypes.LPWSTR),
        ("UserName", wintypes.LPWSTR),
    ]


def read_gemini_credential():
    if os.name != "nt":
        return ""
    vault = ctypes.WinDLL("Advapi32", use_last_error=True)
    credential_pointer = ctypes.POINTER(WindowsCredential)
    credential = credential_pointer()
    vault.CredReadW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(credential_pointer))
    vault.CredReadW.restype = wintypes.BOOL
    vault.CredFree.argtypes = (ctypes.c_void_p,)
    vault.CredFree.restype = None
    if not vault.CredReadW(GEMINI_CREDENTIAL, CRED_TYPE_GENERIC, 0, ctypes.byref(credential)):
        error = ctypes.get_last_error()
        if error == ERROR_NOT_FOUND:
            return ""
        raise ctypes.WinError(error)
    try:
        data = credential.contents
        return ctypes.string_at(data.CredentialBlob, data.CredentialBlobSize).decode("utf-16-le")
    finally:
        vault.CredFree(credential)


def save_gemini_credential(key):
    if os.name != "nt":
        raise OSError("Windows Credential Manager is unavailable.")
    vault = ctypes.WinDLL("Advapi32", use_last_error=True)
    vault.CredWriteW.argtypes = (ctypes.POINTER(WindowsCredential), wintypes.DWORD)
    vault.CredWriteW.restype = wintypes.BOOL
    encoded = key.encode("utf-16-le")
    blob = (ctypes.c_ubyte * len(encoded)).from_buffer_copy(encoded)
    credential = WindowsCredential(
        Type=CRED_TYPE_GENERIC, TargetName=GEMINI_CREDENTIAL, CredentialBlobSize=len(blob),
        CredentialBlob=blob, Persist=CRED_PERSIST_LOCAL_MACHINE, UserName="Gemini",
    )
    if not vault.CredWriteW(ctypes.byref(credential), 0):
        raise ctypes.WinError(ctypes.get_last_error())


def delete_gemini_credential():
    if os.name != "nt":
        return
    vault = ctypes.WinDLL("Advapi32", use_last_error=True)
    vault.CredDeleteW.argtypes = (wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD)
    vault.CredDeleteW.restype = wintypes.BOOL
    if not vault.CredDeleteW(GEMINI_CREDENTIAL, CRED_TYPE_GENERIC, 0):
        error = ctypes.get_last_error()
        if error != ERROR_NOT_FOUND:
            raise ctypes.WinError(error)


def saved_gemini_key():
    try:
        return read_gemini_credential()
    except (OSError, UnicodeError):
        return ""


def gemini_key():
    return saved_gemini_key() or os.environ.get("GEMINI_API_KEY", "").strip()


def valid_gemini_key(key):
    # Credential Manager allows 2560 bytes, and the stored key uses UTF-16.
    return 0 < len(key) <= 1280 and key.isascii() and key.isprintable() and " " not in key


def gemini_reply(turn, history):
    key = gemini_key()
    if not key:
        raise ValueError("Open Connect models to connect Gemini.")
    if not valid_gemini_key(key):
        raise ValueError("The configured Gemini API key contains invalid characters. Check your Gemini setup.")
    return generate_gemini(key, chat_prompt(turn, history), timeout=180)


def gemini_request(key, timeout, payload=None):
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}"
    request = Request(
        url + (":generateContent" if payload is not None else ""),
        data=json.dumps(payload).encode("utf-8") if payload is not None else None,
        headers={"Content-Type": "application/json"},
    )
    request.add_unredirected_header("x-goog-api-key", key)
    try:
        with urlopen(request, timeout=timeout) as response:
            return json.load(response)
    except HTTPError as exc:
        if exc.code in (400, 401, 403):
            raise ValueError("Gemini rejected the request. Check your API key and model access.") from exc
        if exc.code == 429:
            raise ValueError("Gemini's API quota was reached. Check your Google AI Studio limits.") from exc
        raise ValueError(f"Gemini returned HTTP {exc.code}.") from exc
    except (URLError, OSError, ValueError) as exc:
        raise ValueError("Could not get a response from Gemini. Try again.") from exc


def generate_gemini(key, prompt, timeout):
    payload = {"contents": [{"parts": [{"text": prompt}]}]}
    candidates = gemini_request(key, timeout, payload).get("candidates", [])
    if candidates:
        parts = candidates[0].get("content", {}).get("parts", [])
        reply = "".join(part.get("text", "") for part in parts if not part.get("thought")).strip()
        if reply:
            return reply
    raise ValueError("Gemini returned no text for this turn.")


def provider_environment(name, accounts):
    """Return the client's environment, with its sign-in kept in Ghostlight's accounts folder."""
    env = os.environ.copy()
    env.pop("GEMINI_API_KEY", None)
    for key in list(env):
        if key.startswith(("ANTHROPIC_", "CLAUDE_CODE_USE_", "CLAUDE_CODE_OAUTH_", "OPENAI_", "CODEX_API_", "CODEX_INTERNAL_")):
            del env[key]
    for _, _, _, variable in SUBSCRIPTIONS.values():
        env.pop(variable, None)
    home = Path(accounts) / MODELS[name]
    home.mkdir(parents=True, exist_ok=True)
    env[SUBSCRIPTIONS[name][3]] = str(home)
    return env


def subscription_account(name, exe, options):
    """Return the signed-in account's email ("" if the client does not report one), or None."""
    command = ["login", "status"] if name == "GPT" else ["auth", "status"]
    status = subprocess.run([exe, *command], timeout=20, stdin=subprocess.DEVNULL, **options)
    if status.returncode:
        return None
    if name == "GPT":
        return "" if "chatgpt" in (status.stdout + status.stderr).lower() else None
    account = json.loads(status.stdout)
    if account.get("loggedIn") and account.get("authMethod") == "claude.ai":
        email = account.get("email")
        return email if isinstance(email, str) else ""
    return None


def subscription_options(name, folder, accounts):
    return dict(cwd=folder, env=provider_environment(name, accounts), encoding="utf-8",
                errors="replace", capture_output=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def subscription_reply(turn, history, accounts):
    name = turn["recipient"]
    exe = executable(name)
    if not exe:
        raise ValueError(f"Open Connect models to install and sign in to {name}.")
    prompt = chat_prompt(turn, history)
    with tempfile.TemporaryDirectory() as folder:
        options = subscription_options(name, folder, accounts)
        if name == "GPT":
            args = ["-c", 'forced_login_method="chatgpt"', "-c", 'model_provider="openai"',
                    "exec", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "-"]
        else:
            args = ["-p", "--output-format", "text", "--tools", "", "--disallowedTools", "mcp__*",
                    "--no-session-persistence", "--restricted"]
        if subscription_account(name, exe, options) is None:
            raise ValueError(f"Open Connect models and sign in to {name} with your subscription account.")
        result = subprocess.run([exe, *args], input=prompt, timeout=180, **options)
    if result.returncode or not result.stdout.strip():
        raise ValueError(f"{name} could not complete the turn. Check your sign-in and plan limit in {MODELS[name]}, then retry.")
    return result.stdout.strip()


def model_status(name, accounts):
    """Return the model's state, a message, and whether Ghostlight holds a sign-in it can remove."""
    if name == "Gemini":
        saved = saved_gemini_key()
        key = saved or os.environ.get("GEMINI_API_KEY", "").strip()
        if not key:
            return {"state": "missing", "message": "API key needed", "removable": False}
        if not valid_gemini_key(key):
            return {"state": "error", "message": "The configured key contains invalid characters.",
                    "removable": bool(saved)}
        try:
            gemini_request(key, timeout=12)
        except ValueError as exc:
            return {"state": "error", "message": str(exc), "removable": bool(saved)}
        message = "Connected" if saved else "Connected with the GEMINI_API_KEY environment variable"
        return {"state": "ready", "message": message, "removable": bool(saved)}
    exe = executable(name)
    if not exe:
        return {"state": "missing", "message": "Client installation and sign-in needed", "removable": False}
    try:
        with tempfile.TemporaryDirectory() as folder:
            email = subscription_account(name, exe, subscription_options(name, folder, accounts))
    except (OSError, ValueError, AttributeError, subprocess.TimeoutExpired):
        return {"state": "error", "message": "Could not check sign-in. Try checking again.", "removable": False}
    if email is None:
        return {"state": "sign-in", "message": "Subscription sign-in needed", "removable": False}
    return {"state": "ready", "message": f"Connected as {email}" if email else "Connected", "removable": True}


def disconnect_subscription(name, accounts):
    exe = executable(name)
    if not exe:
        return
    logout = SUBSCRIPTIONS[name][2]
    with tempfile.TemporaryDirectory() as folder:
        # Not being signed in already counts as success, so the status check below decides.
        subprocess.run([exe, *logout], timeout=60, stdin=subprocess.DEVNULL,
                       **subscription_options(name, folder, accounts))
    if model_status(name, accounts)["state"] == "ready":
        raise ValueError(f"{name} is still signed in. Try again.")


def connect_subscription(name, accounts, switch=False):
    """Sign in. With switch, sign out of a connected account first so another one can be used."""
    state = model_status(name, accounts)["state"]
    if state == "ready":
        if not switch:
            return
        disconnect_subscription(name, accounts)
    elif state == "error":
        raise ValueError(f"Could not check the existing {name} sign-in. Use Check again to retry.")
    package, login, _, _ = SUBSCRIPTIONS[name]
    options = dict(env=provider_environment(name, accounts),
                   creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0))
    with tempfile.TemporaryDirectory() as folder:
        exe = executable(name)
        if not exe:
            winget = shutil.which("winget.exe")
            if not winget:
                raise ValueError("Windows Package Manager is required to install this client.")
            install = subprocess.run([winget, "install", "--id", package, "--exact", "--source", "winget",
                                      "--no-upgrade"], cwd=folder, timeout=600, **options)
            exe = executable(name)
            if install.returncode or not exe:
                raise ValueError(f"Could not find the {name} client after installation. Reopen Ghostlight and retry.")
        if name == "GPT":
            login = ("-c", 'forced_login_method="chatgpt"', *login)
        result = subprocess.run([exe, *login], cwd=folder, timeout=300, **options)
    if result.returncode or model_status(name, accounts)["state"] != "ready":
        raise ValueError(f"{name} sign-in did not finish. Try again with your subscription account.")


def default_data_dir():
    appdata = os.environ.get("APPDATA") if os.name == "nt" else None
    return Path(appdata) / "Ghostlight" if appdata else Path.home() / ".ghostlight"


class Store:
    """JSON documents in the user's data folder. Each write replaces its file atomically."""

    def __init__(self, folder):
        self.folder = Path(folder)
        self.lock = Lock()

    def read(self, name):
        try:
            data = json.loads((self.folder / f"{name}.json").read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        if not isinstance(data, dict):
            raise ValueError(f"{name}.json is not a JSON object.")
        return data

    def write(self, name, data):
        self.folder.mkdir(parents=True, exist_ok=True)
        path = self.folder / f"{name}.json"
        temporary = path.with_name(path.name + ".tmp")
        with open(temporary, "w", encoding="utf-8") as file:
            json.dump(data, file, ensure_ascii=False)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)

    def theme(self):
        try:
            theme = (self.read("settings") or {}).get("theme")
        except (OSError, ValueError):
            return "dark"
        return theme if theme in THEMES else "dark"


def make_reply(turn, history, live, accounts):
    name = turn["recipient"]
    if not live:
        previous = next((m for m in reversed(history) if m["role"] == "user"), None)
        if previous:
            addressed = " + ".join(previous["recipients"]) if "recipients" in previous else previous.get("recipient", "the chat")
            if addressed == "Both":
                addressed = "GPT + Claude"
            return f'Following your earlier message to {addressed}: “{previous["content"][:220]}”. This turn is addressed to {name}.'
        return f'Your message reached {name}. Switch speakers and ask a follow-up to see how the shared history travels.'
    if name == "Gemini":
        return gemini_reply(turn, history)
    return subscription_reply(turn, history, accounts)



class ChatHandler(BaseHTTPRequestHandler):
    def local_request(self):
        host = self.headers.get("Host")
        port = self.server.server_port
        return host in (f"127.0.0.1:{port}", f"localhost:{port}")

    def same_origin(self):
        return self.headers.get("Origin") == "http://" + self.headers.get("Host", "")

    def cookie_name(self):
        # Browsers share cookies across ports, so each server uses its own name.
        return f"ghostlight-{self.server.server_port}"

    def authorized(self):
        try:
            morsel = SimpleCookie(self.headers.get("Cookie", "")).get(self.cookie_name())
        except CookieError:
            return False
        return morsel is not None and hmac.compare_digest(morsel.value, self.server.token)

    def check_request(self):
        """Allow only this machine's loopback address and the window that holds the launch token."""
        if not self.local_request():
            self.send_error(403)
            return False
        if not self.authorized():
            self.send_data(403, "text/plain", b"Open Ghostlight from Ghostlight.exe.")
            return False
        return True

    def sign_in(self, query):
        token = parse_qs(query).get("token", [""])[0]
        if not hmac.compare_digest(token, self.server.token):
            return self.send_data(403, "text/plain", b"Open Ghostlight from Ghostlight.exe.")
        self.send_response(303)
        self.send_header("Set-Cookie", f"{self.cookie_name()}={self.server.token}; Path=/; HttpOnly; SameSite=Strict")
        self.send_header("Location", "/")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def send_data(self, status, content_type, body):
        self.send_response(status)
        if content_type.startswith("text/") or content_type == "application/json":
            content_type += "; charset=utf-8"
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_json(self, status, obj):
        self.send_data(status, "application/json", json.dumps(obj, ensure_ascii=False).encode())

    def read_json(self, limit, too_large="The request is too large."):
        """Return the request's JSON object, or send an error response and return None."""
        if not self.same_origin():
            self.send_error(403)
            return None
        if self.headers.get_content_type() != "application/json":
            self.send_json(415, {"error": "Expected JSON."})
            return None
        try:
            length = int(self.headers.get("Content-Length", 0))
        except ValueError:
            length = 0
        if not 0 < length <= limit:
            self.send_json(413, {"error": too_large})
            return None
        try:
            body = json.loads(self.rfile.read(length))
        except (ValueError, UnicodeError, RecursionError):
            body = None
        if not isinstance(body, dict):
            self.send_json(400, {"error": "Invalid request."})
            return None
        return body

    def do_GET(self):
        parts = urlsplit(self.path)
        path = parts.path
        if path == "/" and parts.query and self.local_request():
            return self.sign_in(parts.query)
        if not self.check_request():
            return
        if path == "/api/status":
            self.send_json(200, {"mode": "live" if self.server.live else "demo"})
        elif path == "/api/workspace":
            try:
                saved = self.server.store.read("workspace")
            except (OSError, ValueError):
                return self.send_json(500, {"error": "Could not read saved chats."})
            saved = saved or {}
            self.send_json(200, {"revision": saved.get("revision", 0), "workspace": saved.get("workspace")})
        elif path.startswith("/api/models/") and self.server.live and path.rsplit("/", 1)[-1] in SPEAKERS:
            self.send_json(200, model_status(path.rsplit("/", 1)[-1], self.server.accounts))
        elif path == "/":
            page = (ROOT / "index.html").read_text(encoding="utf-8")
            page = page.replace('data-theme="dark"', f'data-theme="{self.server.store.theme()}"', 1)
            self.send_data(200, "text/html", page.encode("utf-8"))
        elif path in ASSETS:
            filename, mime = ASSETS[path]
            self.send_data(200, mime, (ROOT / filename).read_bytes())
        else:
            self.send_error(404)

    def do_PUT(self):
        if not self.check_request():
            return
        if self.path == "/api/workspace":
            return self.save_workspace()
        if self.path == "/api/settings":
            return self.save_settings()
        self.send_error(404)

    def save_workspace(self):
        body = self.read_json(WORKSPACE_LIMIT)
        if body is None:
            return
        workspace, base = body.get("workspace"), body.get("revision")
        if not isinstance(workspace, dict) or type(base) is not int:
            return self.send_json(400, {"error": "Invalid workspace."})
        store = self.server.store
        try:
            with store.lock:
                revision = (store.read("workspace") or {}).get("revision", 0)
                if base != revision:
                    return self.send_json(409, {"error": "Ghostlight changed in another window. Reload to continue."})
                store.write("workspace", {"revision": revision + 1, "workspace": workspace})
        except (OSError, ValueError):
            return self.send_json(500, {"error": "Could not save chats to disk."})
        self.send_json(200, {"revision": revision + 1})

    def save_settings(self):
        body = self.read_json(4096)
        if body is None:
            return
        if body.get("theme") not in THEMES:
            return self.send_json(400, {"error": "Unknown theme."})
        store = self.server.store
        try:
            with store.lock:
                store.write("settings", {"theme": body["theme"]})
        except OSError:
            return self.send_json(500, {"error": "Could not save settings."})
        self.send_json(200, {"theme": body["theme"]})

    def do_POST(self):
        if not self.check_request():
            return
        for prefix, change in (("/api/connect/", self.connect_model), ("/api/disconnect/", self.disconnect_model)):
            if self.path.startswith(prefix):
                name = self.path[len(prefix):]
                if not self.server.live or name not in SPEAKERS:
                    return self.send_error(404)
                return change(name)
        if self.path != "/api/chat":
            return self.send_error(404)
        turn = self.read_json(1024 * 1024, "Start a new conversation to continue.")
        if turn is None:
            return
        try:
            validate(turn, current=True)
            history = turn.get("history", [])
            if not isinstance(history, list):
                raise ValueError("Invalid conversation history.")
            for message in history:
                validate(message)
        except ValueError as exc:
            return self.send_json(400, {"error": str(exc)})
        try:
            content = make_reply(turn, history, self.server.live, self.server.accounts)
        except ValueError as exc:
            return self.send_json(502, {"error": str(exc)})
        except (OSError, subprocess.TimeoutExpired):
            return self.send_json(502, {"error": "The local tool did not finish. Check it in your terminal, then retry."})
        self.send_json(200, {"role": "assistant", "author": turn["recipient"], "content": content,
                             "mode": "live" if self.server.live else "demo"})

    def connect_model(self, name):
        body = self.read_json(8192)
        if body is None:
            return
        lock = CONNECT_LOCKS[name]
        if not lock.acquire(blocking=False):
            return self.send_json(409, {"error": "A connection attempt is already in progress."})
        try:
            if name == "Gemini":
                key = body.get("key")
                if not isinstance(key, str) or not valid_gemini_key(key.strip()):
                    return self.send_json(400, {"error": "Paste an API key without spaces or control characters."})
                key = key.strip()
                generate_gemini(key, "Reply with OK.", timeout=20)
                try:
                    save_gemini_credential(key)
                except OSError:
                    return self.send_json(500, {"error": "Windows Credential Manager could not save the key."})
            else:
                connect_subscription(name, self.server.accounts, switch=body.get("switch") is True)
        except ValueError as exc:
            return self.send_json(502, {"error": str(exc)})
        except (OSError, subprocess.TimeoutExpired):
            return self.send_json(502, {"error": f"{name} setup could not finish. Try again."})
        finally:
            lock.release()
        self.send_json(200, model_status(name, self.server.accounts))

    def disconnect_model(self, name):
        if self.read_json(4096) is None:
            return
        lock = CONNECT_LOCKS[name]
        if not lock.acquire(blocking=False):
            return self.send_json(409, {"error": "A connection change is already in progress."})
        try:
            if name == "Gemini":
                delete_gemini_credential()
            else:
                disconnect_subscription(name, self.server.accounts)
        except ValueError as exc:
            return self.send_json(502, {"error": str(exc)})
        except (OSError, subprocess.TimeoutExpired):
            return self.send_json(502, {"error": f"Could not sign out of {name}. Try again."})
        finally:
            lock.release()
        self.send_json(200, model_status(name, self.server.accounts))


def create_server(port=0, live=False, data_dir=None):
    """Bind the server to loopback. Port 0 picks a free port. Open launch_url to sign in."""
    server = ThreadingHTTPServer(("127.0.0.1", port), ChatHandler)
    server.daemon_threads = True
    server.live = live
    server.store = Store(data_dir or default_data_dir())
    # The GPT and Claude clients keep Ghostlight's sign-ins here, apart from the user's own.
    server.accounts = server.store.folder / "accounts"
    server.token = secrets.token_urlsafe(32)
    server.launch_url = f"http://127.0.0.1:{server.server_port}/?token={server.token}"
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=0, help="default: any free port")
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--open-browser", action="store_true")
    parser.add_argument("--data-dir", type=Path, help="where chats are saved (default: %%APPDATA%%\\Ghostlight)")
    args = parser.parse_args()
    server = create_server(args.port, args.live, args.data_dir)
    print(f"Ghostlight: {server.launch_url}", flush=True)
    if args.open_browser:
        import webbrowser
        webbrowser.open(server.launch_url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("Ghostlight stopped.")
    finally:
        server.server_close()
