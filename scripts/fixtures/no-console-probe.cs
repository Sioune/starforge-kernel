using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;
public static class NoConsoleProbe {
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  public static int Main(string[] args) {
    Console.InputEncoding = new System.Text.UTF8Encoding(false);
    Console.OutputEncoding = new System.Text.UTF8Encoding(false);
    var json = new JavaScriptSerializer();
    if (Environment.GetEnvironmentVariable("STARFORGE_PROBE_PID") != null)
      File.WriteAllText(Environment.GetEnvironmentVariable("STARFORGE_PROBE_PID"), Process.GetCurrentProcess().Id.ToString());
    string input = Console.In.ReadToEnd();
    string result = json.Serialize(new { console = GetConsoleWindow().ToInt64(), input = input, args = args });
    if (args.Length > 0 && args[0] == "exec") {
      Console.WriteLine("{\"type\":\"thread.started\",\"thread_id\":\"no-console-test\"}");
      Console.Out.Flush();
      if (input == "abort-test") { System.Threading.Thread.Sleep(30000); return 0; }
      Console.WriteLine(json.Serialize(new { type = "item.completed", item = new { id = "test", type = "agent_message", text = result } }));
      Console.WriteLine("{\"type\":\"turn.completed\",\"usage\":{\"input_tokens\":0,\"cached_input_tokens\":0,\"output_tokens\":0}}");
      return 0;
    }
    Console.WriteLine(result); Console.Error.WriteLine("stderr-preserved");
    return 23;
  }
}
