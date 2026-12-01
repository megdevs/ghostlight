using System;
using System.Diagnostics;
using System.IO;

internal static class GhostlightLauncher
{
    private static string FindOnPath(string name)
    {
        foreach (string entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            string directory = entry.Trim().Trim('"');
            if (Path.IsPathRooted(directory))
            {
                string candidate = Path.Combine(directory, name);
                if (File.Exists(candidate))
                    return candidate;
            }
        }
        return null;
    }

    private static int Main()
    {
        string directory = AppDomain.CurrentDomain.BaseDirectory;
        string script = Path.Combine(directory, "launch.py");
        if (File.Exists(script) && File.Exists(Path.Combine(directory, "server.py")))
        {
            string managedPython = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                @"Python\bin\python.exe");
            string python = File.Exists(managedPython) ? managedPython : FindOnPath("py.exe");
            string version = python != null && Path.GetFileName(python) == "py.exe" ? "-3 " : "";
            python = python ?? FindOnPath("python.exe");
            if (python != null)
            {
                try
                {
                    Console.CancelKeyPress += (sender, args) => { args.Cancel = true; };
                    using (Process process = Process.Start(new ProcessStartInfo
                    {
                        FileName = python,
                        Arguments = version + "-B \"" + script + "\"",
                        WorkingDirectory = directory,
                        UseShellExecute = false
                    }))
                    {
                        process.WaitForExit();
                        return process.ExitCode;
                    }
                }
                catch (System.ComponentModel.Win32Exception)
                {
                    Console.Error.WriteLine("Could not start Python. Check your Python 3 installation.");
                }
            }
            else
            {
                Console.Error.WriteLine("Install Python 3 from python.org, then reopen Ghostlight.exe.");
            }
        }
        else
        {
            Console.Error.WriteLine("Extract the entire Ghostlight archive, then reopen Ghostlight.exe.");
        }
        if (!Console.IsInputRedirected)
        {
            Console.WriteLine("Press Enter to close.");
            Console.ReadLine();
        }
        return 1;
    }
}
