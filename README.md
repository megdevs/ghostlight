# Ghostlight

Extract the whole archive and double-click **Ghostlight.exe** for your first launch and every later launch. It opens Ghostlight at http://127.0.0.1:8000/. Keep the console open while you use Ghostlight. Press Ctrl+C there to stop the server. Python 3.8 or later is required. Windows Package Manager is used when Ghostlight needs to install a provider client.

## Connect models

Ghostlight checks for existing connections on launch and opens **Connect models** when a provider needs setup. You can start chatting as soon as one provider is connected. Select **Done** to close the panel and use **Connect models** in the workspace header to return later.

- **GPT and Claude** use the existing Codex and Claude Code subscription sign-ins. Select **Sign in**, or **Install and sign in** if the client is missing, and follow the prompts in the window that opens.
- **Gemini** offers **Get a Gemini key** to open Google AI Studio. Enter the key in the masked **Paste key** field and select **Connect Gemini**. Ghostlight makes a short test request before saving the key to Windows Credential Manager for your Windows user. An existing Ghostlight credential is reused. An existing GEMINI_API_KEY environment variable still works when no credential is saved.

## Chat

Select which models should reply, type a message, and press Enter. The selected models receive your message and the thread history in parallel. Each provider uses its own account limits. Conversations and drafts stay in your browser profile. Use the same browser and address to reopen them.

For a local simulation, run server.py with Python and omit the --live flag.

## Build the Windows launcher

On Windows, open PowerShell in the repository root. Use the C# compiler included with .NET Framework 4.x. The command writes `Ghostlight.exe` in the repository root, replacing any existing copy there.

```powershell
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe'
& $csc /nologo /target:exe /platform:anycpu /optimize+ /win32icon:Ghostlight.ico /out:Ghostlight.exe GhostlightLauncher.cs
```

The launcher starts `launch.py` with an existing Python installation. Ghostlight handles provider setup through **Connect models** after launch.

## Windows release archive

Put these files together at the root of the ZIP:

| Purpose | Files |
| --- | --- |
| Launcher and server | `Ghostlight.exe`, `launch.py`, `server.py` |
| Browser interface | `index.html`, `app.js`, `style.css`, `marked.js` |
| Artwork and font | `Ghostlight.ico`, `ghostlight-icon.png`, `Gloock-Regular.ttf` |
| Instructions and notices | `README.md`, `marked-LICENSE.md`, `Gloock-OFL.txt`, `launcher-LICENSE.txt` |

Keep `GhostlightLauncher.cs`, `.gitignore` and `tools/` in the development repository. To package the release, build `Ghostlight.exe`, then run `python tools/build_release.py --version 1.0.0` from the repository root. It reads the table above and writes `dist/Ghostlight-1.0.0.zip`, and stops if any listed file is missing. Browser conversations and drafts, provider sign-ins, and Gemini credentials are stored separately from the archive.
