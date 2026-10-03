using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Web.Script.Serialization;

// GUI-subsystem entry point for scheduled console-only guardians. No shell,
// terminal delegation or interactive prompts; preserve the child's exit code.
public static class BackgroundLauncher {
    public sealed class Settings {
        public string executable { get; set; }
        public string arguments { get; set; }
        public string cwd { get; set; }
        public string logDirectory { get; set; }
    }
    static readonly object LogLock = new object();
    static void Log(string directory, string name, string line) {
        if (line == null) return;
        lock (LogLock) {
            Directory.CreateDirectory(directory);
            string path = Path.Combine(directory, name);
            if (File.Exists(path) && new FileInfo(path).Length > 5 * 1024 * 1024) {
                File.Copy(path, path + ".previous", true);
                File.Delete(path);
            }
            File.AppendAllText(path, line + Environment.NewLine, new UTF8Encoding(false));
        }
    }
    [STAThread]
    public static int Main(string[] args) {
        Settings settings = null;
        try {
            if (args.Length != 1 || !Path.IsPathRooted(args[0])) return 64;
            settings = new JavaScriptSerializer().Deserialize<Settings>(File.ReadAllText(args[0], Encoding.UTF8));
            if (settings == null || !Path.IsPathRooted(settings.executable) ||
                !settings.executable.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(settings.executable) || !Directory.Exists(settings.cwd) ||
                !Path.IsPathRooted(settings.logDirectory) || settings.arguments == null) return 65;
            var start = new ProcessStartInfo(settings.executable, settings.arguments) {
                WorkingDirectory = settings.cwd, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            using (var child = new Process()) {
                child.StartInfo = start;
                child.OutputDataReceived += (sender, e) => Log(settings.logDirectory, "stdout.log", e.Data);
                child.ErrorDataReceived += (sender, e) => Log(settings.logDirectory, "stderr.log", e.Data);
                child.Start();
                child.BeginOutputReadLine(); child.BeginErrorReadLine(); child.StandardInput.Close();
                child.WaitForExit();
                return child.ExitCode;
            }
        } catch (Exception error) {
            try { if (settings != null) Log(settings.logDirectory, "launcher-error.log", error.ToString()); } catch {}
            return 70;
        }
    }
}
