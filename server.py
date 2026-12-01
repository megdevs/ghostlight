"""Local, user-directed model chat. Run python server.py or python server.py --live."""
import argparse
import ctypes
from ctypes import wintypes
import shutil
import subprocess
import tempfile
from threading import Lock
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parent
MODELS = {"GPT": "codex", "Claude": "claude"}
SUBSCRIPTIONS = {
    "GPT": ("OpenAI.Codex", ("login",)),
    "Claude": ("Anthropic.ClaudeCode", ("auth", "login")),
}
SPEAKERS = (*MODELS, "Gemini")
CONNECT_LOCKS = {name: Lock() for name in SPEAKERS}
GEMINI_MODEL = "gemini-3.5-flash-lite"
GEMINI_CREDENTIAL = "Ghostlight/Gemini"
CRED_TYPE_GENERIC = 1
CRED_PERSIST_LOCAL_MACHINE = 2  # Current user, across sign-in sessions on this PC.
ERROR_NOT_FOUND = 1168
ASSETS = {"/marked.js": ("marked.js", "text/javascript"), "/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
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


def gemini_key():
    try:
        stored = read_gemini_credential()
    except (OSError, UnicodeError):
        stored = ""
    return stored or os.environ.get("GEMINI_API_KEY", "").strip()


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


def provider_environment():
    env = os.environ.copy()
    env.pop("GEMINI_API_KEY", None)
    for key in list(env):
        if key.startswith(("ANTHROPIC_", "CLAUDE_CODE_USE_", "CLAUDE_CODE_OAUTH_", "OPENAI_", "CODEX_API_", "CODEX_INTERNAL_")):
            del env[key]
    return env


def subscription_signed_in(name, exe, options):
    command = ["login", "status"] if name == "GPT" else ["auth", "status"]
    status = subprocess.run([exe, *command], timeout=20, stdin=subprocess.DEVNULL, **options)
    if status.returncode:
        return False
    if name == "GPT":
        return "chatgpt" in (status.stdout + status.stderr).lower()
    account = json.loads(status.stdout)
    return account.get("loggedIn") and account.get("authMethod") == "claude.ai"


def subscription_options(folder):
    return dict(cwd=folder, env=provider_environment(), encoding="utf-8",
                errors="replace", capture_output=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))


def subscription_reply(turn, history):
    name = turn["recipient"]
    exe = executable(name)
    if not exe:
        raise ValueError(f"Open Connect models to install and sign in to {name}.")
    prompt = chat_prompt(turn, history)
    with tempfile.TemporaryDirectory() as folder:
        options = subscription_options(folder)
        if name == "GPT":
            args = ["-c", 'forced_login_method="chatgpt"', "-c", 'model_provider="openai"',
                    "exec", "--skip-git-repo-check", "--ephemeral", "--sandbox", "read-only", "-"]
        else:
            args = ["-p", "--output-format", "text", "--tools", "", "--disallowedTools", "mcp__*",
                    "--no-session-persistence", "--restricted"]
        if not subscription_signed_in(name, exe, options):
            raise ValueError(f"Open Connect models and sign in to {name} with your subscription account.")
        result = subprocess.run([exe, *args], input=prompt, timeout=180, **options)
    if result.returncode or not result.stdout.strip():
        raise ValueError(f"{name} could not complete the turn. Check your sign-in and plan limit in {MODELS[name]}, then retry.")
    return result.stdout.strip()


def model_status(name):
    if name == "Gemini":
        key = gemini_key()
        if not key:
            return "missing", "API key needed"
        if not valid_gemini_key(key):
            return "error", "The configured key contains invalid characters."
        try:
            gemini_request(key, timeout=12)
        except ValueError as exc:
            return "error", str(exc)
        return "ready", "Connected"
    exe = executable(name)
    if not exe:
        return "missing", "Client installation and sign-in needed"
    try:
        with tempfile.TemporaryDirectory() as folder:
            if subscription_signed_in(name, exe, subscription_options(folder)):
                return "ready", "Connected"
    except (OSError, ValueError, AttributeError, subprocess.TimeoutExpired):
        return "error", "Could not check sign-in. Try checking again."
    return "sign-in", "Subscription sign-in needed"


def connect_subscription(name):
    state, _ = model_status(name)
    if state == "ready":
        return
    if state == "error":
        raise ValueError(f"Could not check the existing {name} sign-in. Use Check again to retry.")
    package, login = SUBSCRIPTIONS[name]
    options = dict(env=provider_environment(), creationflags=getattr(subprocess, "CREATE_NEW_CONSOLE", 0))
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
    if result.returncode or model_status(name)[0] != "ready":
        raise ValueError(f"{name} sign-in did not finish. Try again with your subscription account.")


def make_reply(turn, history, live):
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
    return subscription_reply(turn, history)



class ChatHandler(BaseHTTPRequestHandler):
    def local_request(self):
        host = self.headers.get("Host")
        port = self.server.server_port
        return host in (f"127.0.0.1:{port}", f"localhost:{port}")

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
        self.send_data(status, "application/json", json.dumps(obj).encode())

    def do_GET(self):
        if not self.local_request():
            return self.send_error(403)
        path = urlsplit(self.path).path
        if path == "/api/status":
            self.send_json(200, {"mode": "live" if self.server.live else "demo"})
        elif path.startswith("/api/models/") and self.server.live and path.rsplit("/", 1)[-1] in SPEAKERS:
            name = path.rsplit("/", 1)[-1]
            state, message = model_status(name)
            self.send_json(200, {"state": state, "message": message})
        elif path in ASSETS:
            filename, mime = ASSETS[path]
            self.send_data(200, mime, (ROOT / filename).read_bytes())
        else:
            self.send_error(404)

    def do_POST(self):
        if not self.local_request():
            return self.send_error(403)
        if self.path.startswith("/api/connect/"):
            name = self.path[len("/api/connect/"):]
            if not self.server.live or name not in SPEAKERS:
                return self.send_error(404)
            return self.connect_model(name)
        if self.path != "/api/chat":
            return self.send_error(404)
        origin = self.headers.get("Origin")
        if origin and origin != "http://" + self.headers.get("Host", ""):
            return self.send_error(403)
        if self.headers.get_content_type() != "application/json":
            return self.send_json(415, {"error": "Expected JSON."})
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 1024 * 1024:
                return self.send_json(413, {"error": "Start a new conversation to continue."})
            turn = json.loads(self.rfile.read(length))
            validate(turn, current=True)
            history = turn.get("history", [])
            if not isinstance(history, list):
                raise ValueError("Invalid conversation history.")
            for message in history:
                validate(message)
        except (ValueError, UnicodeError) as exc:
            return self.send_json(400, {"error": str(exc)})
        try:
            content = make_reply(turn, history, self.server.live)
        except ValueError as exc:
            return self.send_json(502, {"error": str(exc)})
        except (OSError, subprocess.TimeoutExpired):
            return self.send_json(502, {"error": "The local tool did not finish. Check it in your terminal, then retry."})
        self.send_json(200, {"role": "assistant", "author": turn["recipient"], "content": content,
                             "mode": "live" if self.server.live else "demo"})

    def connect_model(self, name):
        if self.headers.get("Origin") != "http://" + self.headers["Host"]:
            return self.send_error(403)
        if self.headers.get_content_type() != "application/json":
            return self.send_json(415, {"error": "Expected JSON."})
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 < length <= 8192:
                raise ValueError()
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError()
        except (ValueError, RecursionError):
            return self.send_json(400, {"error": "Invalid connection request."})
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
                connect_subscription(name)
        except ValueError as exc:
            return self.send_json(502, {"error": str(exc)})
        except (OSError, subprocess.TimeoutExpired):
            return self.send_json(502, {"error": f"{name} setup could not finish. Try again."})
        finally:
            lock.release()
        self.send_json(200, {"state": "ready", "message": "Connected"})


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--live", action="store_true")
    parser.add_argument("--open-browser", action="store_true")
    args = parser.parse_args()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), ChatHandler)
    server.live = args.live
    print(f"Ghostlight: http://127.0.0.1:{args.port}/", flush=True)
    if args.open_browser:
        import webbrowser
        webbrowser.open(f"http://127.0.0.1:{args.port}/")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("Ghostlight stopped.")
    finally:
        server.server_close()

