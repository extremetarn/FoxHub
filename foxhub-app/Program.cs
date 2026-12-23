// SPDX-License-Identifier: AGPL-3.0-only
using System.Runtime.InteropServices;
namespace FoxHubApp;

sealed class HubWindow : Form {
  const int WS_THICKFRAME = 0x40000, WS_SYSMENU = 0x80000, WS_MINIMIZEBOX = 0x20000, WS_MAXIMIZEBOX = 0x10000;
  const int WM_NCCALCSIZE = 0x83, WM_NCLBUTTONDOWN = 0xA1, WM_GETMINMAXINFO = 0x24;
  [DllImport("user32.dll")] static extern bool ReleaseCapture();
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd,int msg,IntPtr wp,IntPtr lp);
  [StructLayout(LayoutKind.Sequential)]
  struct MinMax { public Point reserved,maxSize,maxPosition,minTrackSize,maxTrackSize; }
  public HubWindow() { FormBorderStyle = FormBorderStyle.None; }
  protected override CreateParams CreateParams {
    get {
      var cp=base.CreateParams;
      cp.Style |= WS_THICKFRAME | WS_SYSMENU | WS_MINIMIZEBOX | WS_MAXIMIZEBOX;
      return cp;
    }
  }
  protected override void WndProc(ref Message m) {
    if(m.Msg==WM_NCCALCSIZE) { m.Result=IntPtr.Zero; return; }
    base.WndProc(ref m);
    if(m.Msg==WM_GETMINMAXINFO && m.LParam!=IntPtr.Zero){
      var display=Screen.FromHandle(m.HWnd);
      var work=display.WorkingArea;
      var limits=Marshal.PtrToStructure<MinMax>(m.LParam);
      limits.maxPosition=new Point(work.Left-display.Bounds.Left,work.Top-display.Bounds.Top);
      limits.maxSize=new Point(work.Width,work.Height);
      Marshal.StructureToPtr(limits,m.LParam,false);
    }
  }
  public void WindowAction(string action) {
    if(IsDisposed)return;
    switch(action){
      case "min": WindowState=FormWindowState.Minimized; break;
      case "max": WindowState=WindowState==FormWindowState.Maximized?FormWindowState.Normal:FormWindowState.Maximized; break;
      case "close": Close(); break;
      default:
        if(WindowState!=FormWindowState.Normal) return;
        int hit=action switch { "w"=>10,"e"=>11,"n"=>12,"nw"=>13,"ne"=>14,"s"=>15,"sw"=>16,"se"=>17,_=>0 };
        if(hit==0)return;
        var pos=Cursor.Position;
        ReleaseCapture();
        SendMessage(Handle,WM_NCLBUTTONDOWN,(IntPtr)hit,(IntPtr)((pos.Y<<16)|(pos.X&65535)));
        break;
    }
  }
}

static class Program {
  static readonly int Port = int.TryParse(Environment.GetEnvironmentVariable("FOXHUB_PORT"),out var port) && port>0 && port<=65535 ? port : 43132;
  static readonly string Origin = $"http://127.0.0.1:{Port}";
  static readonly string HealthUrl = Origin+"/health";
  static readonly string PanelUrl = Origin+"/panel";
  static readonly string HubDir = Path.Combine(AppContext.BaseDirectory,"hub");
  static readonly string StateDir = Path.GetFullPath(Environment.GetEnvironmentVariable("FOXHUB_STATE") ??
    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),".foxhub"));
  static readonly string ExeLog = Path.Combine(StateDir,"desktop.log");

  static void Log(string message) {
    try { Directory.CreateDirectory(Path.GetDirectoryName(ExeLog)!); File.AppendAllText(ExeLog, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} {message}\n"); } catch { }
  }

  [STAThread]
  static void Main() {
    Log("FoxHub.exe starting");
    ApplicationConfiguration.Initialize();
    var form = new HubWindow {
      Text = "FoxHub",
      Width = 1160, Height = 800, MinimumSize = new Size(420,520),
      StartPosition = FormStartPosition.CenterScreen,
      Icon = TryIcon(),
    };
    try {
      var asm = System.Reflection.Assembly.GetExecutingAssembly();
      using var ms = asm.GetManifestResourceStream("FoxHubApp.foxhub.ico");
      if (ms != null) form.Icon = new Icon(ms);
    } catch { /* fall back to TryIcon() result */ }
    var web = new Microsoft.Web.WebView2.WinForms.WebView2 {
      Dock = DockStyle.Fill,
      CreationProperties = new Microsoft.Web.WebView2.WinForms.CoreWebView2CreationProperties {
        Language = System.Globalization.CultureInfo.CurrentUICulture.Name,
        UserDataFolder = Path.Combine(StateDir, "desktop.WebView2")
      },
    };
    form.Controls.Add(web);
    var keepalive = new System.Windows.Forms.Timer { Interval = 15000 };
    bool connected = false;
    async Task Connect() {
      keepalive.Stop();
      try {
        var online = await Task.Run(() => { EnsureServerUp(); return Ping(); });
        if (form.IsDisposed) return;
        if (!online && !connected) {
          MessageBox.Show(form, $"FoxHub 启动失败。请检查端口 {Port} 及日志。\nFoxHub could not start. Check port {Port} and the log.\n{ExeLog}", "FoxHub");
          form.Close();
          return;
        }
        if (!connected) {
          await web.EnsureCoreWebView2Async();
          if (form.IsDisposed) return;
          var core = web.CoreWebView2;
          core.Settings.IsNonClientRegionSupportEnabled = true;
          core.DocumentTitleChanged += (_,_) => {
            if (!form.IsDisposed && core.Source == PanelUrl && core.DocumentTitle.StartsWith("FoxHub"))
              form.Text = core.DocumentTitle;
          };
          // Pair only the local panel's Git request. The credential is never part of the
          // page URL, the general panel API, or a message visible to page scripts.
          var gitList = Origin+"/panel-git/list";
          core.AddWebResourceRequestedFilter(gitList,Microsoft.Web.WebView2.Core.CoreWebView2WebResourceContext.All);
          core.WebResourceRequested += (_,e) => {
            var request = e.Request;
            if (core.Source!=PanelUrl || request.Uri!=gitList || request.Method!="POST") return;
            try {
              var key = File.ReadAllText(Path.Combine(StateDir,"git-panel.key")).Trim();
              if(System.Text.RegularExpressions.Regex.IsMatch(key,@"^foxhub-git-v1:[a-f0-9]{64}$"))
                request.Headers.SetHeader("X-FoxHub-Git",key);
            } catch { Log("Git pairing unavailable. Check the state directory."); }
          };
          core.NavigationStarting += (_,e) => {
            if(e.Uri!=PanelUrl && !System.Text.RegularExpressions.Regex.IsMatch(e.Uri,
                System.Text.RegularExpressions.Regex.Escape(Origin).Insert(0,"^")+@"/v1/files/[0-9a-f-]{36}/download$")) e.Cancel=true;
          };
          core.WebMessageReceived += (_,e) => {
            if(e.Source!=PanelUrl || form.IsDisposed) return;
            string action;
            try { action=e.TryGetWebMessageAsString(); } catch { return; }
            form.BeginInvoke(new Action(()=>form.WindowAction(action)));
          };
          void SyncFrame(){
            if(!form.IsDisposed && !web.IsDisposed && core.Source==PanelUrl)
              core.PostWebMessageAsString(form.WindowState==FormWindowState.Maximized?"maximized":"normal");
          }
          form.Resize += (_,_)=>SyncFrame();
          core.NavigationCompleted += (_,e)=>{
            Log(e.IsSuccess ? "Panel ready" : "Panel navigation failed: " + e.WebErrorStatus);
            SyncFrame();
          };
          core.Navigate(PanelUrl);
          connected = true;
        }
      } catch (Exception e) {
        Log("Connect: " + e.Message);
        if (!connected && !form.IsDisposed) {
          try {
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(PanelUrl) { UseShellExecute = true });
            Log("Opened panel in default browser");
          } catch (Exception browserError) {
            Log("Browser: " + browserError.Message);
            MessageBox.Show(form, "请在浏览器中打开以下地址。\nOpen this address in your browser.\n" + PanelUrl, "FoxHub");
          }
          form.Close();
        }
      }
      finally { if (!form.IsDisposed) keepalive.Start(); }
    }
    form.Shown += async (_s, _e) => await Connect();
    keepalive.Tick += async (_s, _e) => {
      keepalive.Stop();
      if (!await Task.Run(Ping)) await Connect();
      else if (!form.IsDisposed) keepalive.Start();
    };
    Application.Run(form);
  }

  static void EnsureServerUp() {
    if (Ping()) { Log("server already up"); return; }
    try {
      var node = FindNode();
      if (node == null) { Log("ERROR: node.exe missing. Extract the full package or install Node.js 24.16+."); return; }
      var psi = new System.Diagnostics.ProcessStartInfo {
        FileName = node, Arguments = "server.mjs",
        WorkingDirectory = HubDir,
        UseShellExecute = false,
        CreateNoWindow = true,
        RedirectStandardOutput = false, RedirectStandardError = false,
      };
      psi.Environment["FOXHUB_PORT"]=Port.ToString();
      psi.Environment["FOXHUB_STATE"]=StateDir;
      var source = Path.Combine(AppContext.BaseDirectory, "SOURCE.txt");
      if (!psi.Environment.ContainsKey("FOXHUB_SOURCE_URL") && File.Exists(source))
        psi.Environment["FOXHUB_SOURCE_URL"] = File.ReadAllText(source).Trim();
      var p = System.Diagnostics.Process.Start(psi);
      Log($"spawned server pid={p?.Id} node={node}");
      for (int i = 0; i < 60 && !Ping(); i++) Thread.Sleep(250);
      Log(Ping() ? "server became healthy" : "ERROR: server did not become healthy in 15s");
    } catch (Exception ex) {
      Log("ERROR EnsureServerUp: " + ex);

    }
  }

  static readonly System.Net.Http.HttpClient Http = new(new System.Net.Http.HttpClientHandler {
    UseProxy = false, AllowAutoRedirect = false
  }) { Timeout = TimeSpan.FromMilliseconds(1500) };
  static bool Ping() {
    try { using var response = Http.GetAsync(HealthUrl).GetAwaiter().GetResult(); return response.IsSuccessStatusCode && response.Content.ReadAsStringAsync().GetAwaiter().GetResult().Contains("foxhub"); }
    catch { return false; }
  }

  static string FindNode() {
    var executable = Environment.GetEnvironmentVariable("FOXHUB_NODE");
    if (File.Exists(executable)) return Path.GetFullPath(executable);
    var bundled = Path.Combine(AppContext.BaseDirectory, "runtime", "node.exe");
    if (File.Exists(bundled)) return bundled;
    var path = Environment.GetEnvironmentVariable("PATH") ?? "";
    foreach (var dir in path.Split(';')) {
      try {
        var p = Path.Combine(dir.Trim(), "node.exe");
        if (File.Exists(p)) { Log("node found via PATH: " + p); return p; }
      } catch { }
    }
    Log("node NOT found; PATH dirs scanned: " + path.Split(';').Length);
    return null;
  }

  static Icon TryIcon() {
    try {
      var path = Path.Combine(AppContext.BaseDirectory, "foxhub.ico");
      return File.Exists(path) ? new Icon(path) : SystemIcons.Application;
    } catch { return SystemIcons.Application; }
  }
}
