# Ghostlight

Extract the whole archive and double-click **Ghostlight.exe**. Ghostlight opens in its own window, and closing the window stops it. Opening Ghostlight.exe again while it is running brings the existing window to the front. Nothing else needs to be installed. Ghostlight uses the Microsoft Edge WebView2 Runtime, which is included with Windows 11 and current versions of Windows 10. Windows Package Manager is used when Ghostlight needs to install a provider client.

If Ghostlight says Windows blocked some of its files, delete the extracted folder, right-click the downloaded ZIP, choose **Properties**, tick **Unblock**, select **OK** and extract it again. Ghostlight normally clears this download mark itself, but cannot when its folder is read-only. Ghostlight also needs .NET Framework 4.7.2 or later, which Windows 10 (version 1803 or later) and Windows 11 include.

## Connect models

Ghostlight checks for existing connections on launch and opens **Connect models** when a provider needs setup. You can start chatting as soon as one provider is connected. Select **Done** to close the panel and use **Connect models** in the workspace header to return later.

- **GPT and Claude** use the existing Codex and Claude Code subscription sign-ins. Select **Sign in**, or **Install and sign in** if the client is missing, and follow the prompts in the window that opens.
- **Gemini** offers **Get a Gemini key** to open Google AI Studio in your browser. Enter the key in the masked **Paste key** field and select **Connect Gemini**. Ghostlight makes a short test request before saving the key to Windows Credential Manager for your Windows user. An existing Ghostlight credential is reused. An existing GEMINI_API_KEY environment variable still works when no credential is saved.

## Chat

Select which models should reply, type a message, and press Enter. The selected models receive your message and the thread history in parallel. Each provider uses its own account limits.

Conversations, drafts and the theme are saved in `%APPDATA%\Ghostlight` for your Windows user, so they are kept when you replace or move the Ghostlight folder. Use **Manage chats** › **Back up chats** to save a JSON copy, and **Restore chats** to load one.

### Moving chats from the browser version

Earlier versions of Ghostlight kept chats in your web browser. To bring them over, open the earlier version, select **Manage chats** › **Back up chats**, then open the new Ghostlight.exe and select **Manage chats** › **Restore chats** with that file.

## Run from source

The app runs on Python 3.8 or later. `server.py` alone needs only the standard library:

```powershell
python server.py --open-browser          # local simulation in your browser, no providers needed
python server.py --live --open-browser   # real providers in your browser
```

Each run picks a free port and opens a one-time sign-in link, so open Ghostlight through the printed or opened link rather than by typing the address. Add `--data-dir <folder>` to keep test chats away from your real ones.

To run the desktop window from source, install the build requirements (below) and run `python launch.py`. Add `--demo` for simulated replies, and `--debug` for developer tools.

## Build the Windows app

On Windows, open PowerShell in the repository root and create the build environment once:

```powershell
py -3 -m venv .venv
.venv\Scripts\python -m pip install -r requirements-build.txt
```

Then build the release:

```powershell
.venv\Scripts\python tools\build_release.py --version 1.0.0
```

The script runs PyInstaller to create `build\dist\Ghostlight\Ghostlight.exe`, collects the license texts of Python and every bundled package into `THIRD-PARTY-NOTICES.txt`, and writes `dist\Ghostlight-1.0.0.zip`. It stops if any file listed below is missing.

## Windows release archive

The ZIP holds `Ghostlight.exe` and its `_internal` folder from PyInstaller, `THIRD-PARTY-NOTICES.txt`, and the files below. **Bundled** files go inside the app. **Archive root** files sit next to Ghostlight.exe.

| Purpose | Files | Location |
| --- | --- | --- |
| Interface | `index.html`, `app.js`, `style.css`, `marked.js` | bundled |
| Artwork and font | `Ghostlight.ico`, `ghostlight-icon.png`, `Gloock-Regular.ttf` | bundled |
| Instructions and notices | `README.md`, `marked-LICENSE.md`, `Gloock-OFL.txt` | archive root |

Keep `launch.py`, `server.py`, `requirements-build.txt`, `.gitignore` and `tools/` in the development repository. Saved chats, provider sign-ins and Gemini credentials are stored separately from the archive.
