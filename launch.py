"""Desktop entry point: runs the Ghostlight server and shows it in a native window."""
import ctypes
from ctypes import wintypes
import os
import sys
import threading

# A windowed build has no console, so print() and request logs need somewhere to go.
for _stream in ("stdout", "stderr"):
    if getattr(sys, _stream) is None:
        setattr(sys, _stream, open(os.devnull, "w", encoding="utf-8"))

import webview  # noqa: E402  (after the stream fix above)

import server  # noqa: E402

TITLE = "Ghostlight"
MUTEX_NAME = "Local\\Ghostlight.SingleInstance"
ERROR_ALREADY_EXISTS = 183
SW_RESTORE = 9
FLUSH_TIMEOUT = 5  # seconds to wait for the last chat edits to be saved on close


def show_error(text):
    ctypes.windll.user32.MessageBoxW(None, text, TITLE, 0x10)  # MB_ICONERROR


def own_window():
    """Find the top-level window that another copy of this executable opened."""
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.QueryFullProcessImageNameW.argtypes = (wintypes.HANDLE, wintypes.DWORD, wintypes.LPWSTR,
                                                    ctypes.POINTER(wintypes.DWORD))
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    executable = os.path.normcase(os.path.abspath(sys.executable))
    found = []

    def image_path(pid):
        process = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not process:
            return ""
        try:
            size = wintypes.DWORD(32768)
            buffer = ctypes.create_unicode_buffer(size.value)
            if not kernel32.QueryFullProcessImageNameW(process, 0, buffer, ctypes.byref(size)):
                return ""
            return os.path.normcase(buffer.value)
        finally:
            kernel32.CloseHandle(process)

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def check(window, _):
        title = ctypes.create_unicode_buffer(len(TITLE) + 2)
        user32.GetWindowTextW(window, title, len(title))
        if title.value == TITLE:
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(window, ctypes.byref(pid))
            if pid.value != os.getpid() and image_path(pid.value) == executable:
                found.append(window)
                return False
        return True

    user32.EnumWindows(check, 0)
    return found[0] if found else None


def claim_single_instance():
    """Return a mutex handle for this copy, or None after focusing the copy already running."""
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateMutexW.restype = wintypes.HANDLE
    handle = kernel32.CreateMutexW(None, False, MUTEX_NAME)
    if handle and ctypes.get_last_error() != ERROR_ALREADY_EXISTS:
        return handle
    window = own_window()
    if window:
        ctypes.windll.user32.ShowWindow(window, SW_RESTORE)
        ctypes.windll.user32.SetForegroundWindow(window)
    return None


class CloseGuard:
    """Hold the first close until the page has saved its last edits, then close for real.

    pywebview runs the closing handler on the UI thread, which evaluate_js also needs,
    so the wait happens on a worker thread instead.
    """

    def __init__(self, window):
        self.window = window
        self.saved = False
        self.started = False

    def on_closing(self):
        if self.saved:
            return True
        if not self.started:
            self.started = True
            threading.Thread(target=self.finish, name="ghostlight-close", daemon=True).start()
        return False

    def finish(self):
        done = threading.Event()
        try:
            self.window.evaluate_js("window.ghostlightFlush ? window.ghostlightFlush() : true",
                                    lambda _: done.set())
            done.wait(FLUSH_TIMEOUT)
        except Exception:  # The page may not have loaded; there is nothing to save then.
            pass
        self.saved = True
        self.window.destroy()


def enable_context_menu(window):
    """pywebview hides the right-click menu outside debug mode; chat needs cut, copy and paste."""
    try:
        from System import Action  # pythonnet, loaded by pywebview's WinForms backend
        view = window.native.browser.webview

        def enable():
            view.CoreWebView2.Settings.AreDefaultContextMenusEnabled = True

        window.native.Invoke(Action(enable))
    except Exception:  # Keyboard shortcuts still work without the menu.
        pass


def main():
    instance = claim_single_instance()
    if instance is None:
        return 0
    try:
        httpd = server.create_server(port=0, live="--demo" not in sys.argv[1:])
    except OSError as error:
        show_error(f"Ghostlight could not start its local server.\n\n{error}")
        return 1
    threading.Thread(target=httpd.serve_forever, name="ghostlight-server", daemon=True).start()
    webview.settings["ALLOW_DOWNLOADS"] = True  # Back up chats saves a JSON file.
    window = webview.create_window(TITLE, httpd.launch_url, width=1200, height=820, min_size=(720, 520),
                                   background_color="#242026", text_select=True)
    window.events.closing += CloseGuard(window).on_closing
    window.events.loaded += lambda: enable_context_menu(window)
    try:
        webview.start(private_mode=True, debug="--debug" in sys.argv[1:])
    except Exception as error:
        show_error("Ghostlight could not open its window. Install or repair the Microsoft Edge WebView2 "
                   f"Runtime, then reopen Ghostlight.\n\n{error}")
        return 1
    finally:
        httpd.shutdown()
        # Wait for a save that is already writing to disk.
        with httpd.store.lock:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
