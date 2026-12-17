# The Whimsical Pig: NAS preview helper (version 3)
#
# Runs on the always-on shop desktop next to rclone. It makes picture previews of files on the NAS
# the same way File Explorer makes thumbnails: photos (small and quick instead of the full file),
# and any other file File Explorer can draw a picture of (CorelDRAW, Wilcom, ... when those programs
# are installed on this computer). The order app asks for them through the Cloudflare tunnel
# (nas-preview.thewhimsicalpig.com, locked to the app).
#
# Several previews are made at once, and a file that takes longer than 10 seconds is skipped,
# so one stuck file can't hold up the rest.
#
# Settings: nas-preview.json in the same folder. Log: nas-preview.log in the same folder.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfg = Get-Content -Raw -LiteralPath (Join-Path $here 'nas-preview.json') | ConvertFrom-Json
$port = if ($cfg.port) { [int]$cfg.port } else { 8081 }
$logFile = Join-Path $here 'nas-preview.log'

# Sign in to the NAS with its own login when one is given (a Windows service has no saved NAS login).
# Clearing an old connection that isn't there is normal, so messages from that step are ignored.
function Write-Log($m) { try { Add-Content -LiteralPath $logFile -Value ("{0:yyyy-MM-dd HH:mm:ss}  {1}" -f (Get-Date), $m) } catch {} }
if ($cfg.nasUser) {
  $ErrorActionPreference = 'Continue'
  & net.exe use "\\$($cfg.server)\IPC`$" /delete /y *> $null
  $out = (& net.exe use "\\$($cfg.server)\IPC`$" "/user:$($cfg.nasUser)" "$($cfg.nasPass)" 2>&1 | Out-String).Trim()
  $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE -eq 0) { Write-Log "NAS sign-in worked." } else { Write-Log "NAS sign-in failed: $out" }
} else { Write-Log "No NAS login in nas-preview.json; using this computer's saved NAS login." }
$first = @($cfg.shares)[0]
if (Test-Path -LiteralPath "\\$($cfg.server)\$first") { Write-Log "Can see \\$($cfg.server)\$first" } else { Write-Log "CAN'T see \\$($cfg.server)\$first. Check nasUser and nasPass in nas-preview.json." }

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.IO;
using System.Net;
using System.Text;
using System.Threading;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;

public static class WpPreview {
  [ComImport, Guid("bcc18b79-ba16-442f-80c4-8a59c30c463b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItemImageFactory { [PreserveSig] int GetImage(SIZE size, int flags, out IntPtr phbm); }
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int cx; public int cy; }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
    [MarshalAs(UnmanagedType.Interface)] out IShellItemImageFactory ppv);
  [StructLayout(LayoutKind.Sequential)] struct BITMAP { public int bmType, bmWidth, bmHeight, bmWidthBytes; public ushort bmPlanes, bmBitsPixel; public IntPtr bmBits; }
  [StructLayout(LayoutKind.Sequential)] struct BITMAPINFOHEADER { public int biSize, biWidth, biHeight; public short biPlanes, biBitCount;
    public int biCompression, biSizeImage, biXPelsPerMeter, biYPelsPerMeter, biClrUsed, biClrImportant; }
  [StructLayout(LayoutKind.Sequential)] struct DIBSECTION { public BITMAP dsBm; public BITMAPINFOHEADER dsBmih; public int f0, f1, f2; public IntPtr dshSection; public int dsOffset; }
  [DllImport("gdi32.dll")] static extern int GetObject(IntPtr h, int c, out DIBSECTION ds);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);

  static string server, auth, logPath;
  static string[] shares;
  static int timeoutMs = 10000;
  static Semaphore busy = new Semaphore(4, 4);   // at most 4 previews being made at once
  static object logLock = new object();

  public static void Log(string m) {
    try {
      lock (logLock) {
        if (File.Exists(logPath) && new FileInfo(logPath).Length > 2000000) File.Delete(logPath);
        File.AppendAllText(logPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + m + Environment.NewLine);
      }
    } catch { }
  }

  public static void Serve(int port, string nasServer, string[] nasShares, string appUser, string appPass, string log) {
    server = nasServer; shares = nasShares; logPath = log;
    auth = "Basic " + Convert.ToBase64String(Encoding.UTF8.GetBytes(appUser + ":" + appPass));
    HttpListener l = new HttpListener();
    l.Prefixes.Add("http://+:" + port + "/");
    l.Start();
    Log("Preview helper (v2) started on port " + port);
    while (true) {
      HttpListenerContext ctx = l.GetContext();
      ThreadPool.QueueUserWorkItem(Handle, ctx);
    }
  }

  static void Send(HttpListenerResponse res, int status, string type, byte[] body) {
    res.StatusCode = status; res.ContentType = type; res.ContentLength64 = body.Length;
    res.OutputStream.Write(body, 0, body.Length);
  }
  static void Text(HttpListenerResponse res, int status, string t) { Send(res, status, "text/plain; charset=utf-8", Encoding.UTF8.GetBytes(t)); }

  static void Handle(object o) {
    HttpListenerContext ctx = (HttpListenerContext)o;
    HttpListenerRequest req = ctx.Request; HttpListenerResponse res = ctx.Response;
    try {
      if (req.Headers["Authorization"] != auth) {
        res.AddHeader("WWW-Authenticate", "Basic realm=\"NAS preview\"");
        Text(res, 401, "Sign in with the wpapp login."); return;
      }
      Dictionary<string, string> q = new Dictionary<string, string>();
      foreach (string kv in req.Url.Query.TrimStart('?').Split('&')) {
        int eq = kv.IndexOf('=');
        if (eq > 0) q[Uri.UnescapeDataString(kv.Substring(0, eq))] = Uri.UnescapeDataString(kv.Substring(eq + 1));
      }
      if (req.Url.AbsolutePath == "/ping") { Text(res, 200, "ok"); return; }
      if (req.Url.AbsolutePath != "/thumb") { Text(res, 404, "Not here."); return; }
      string p; q.TryGetValue("path", out p);
      List<string> parts = new List<string>();
      foreach (string s in (p ?? "").Split('/')) if (s != "") parts.Add(s);
      bool okShare = false;
      if (parts.Count >= 2) foreach (string s in shares) if (string.Equals(s, parts[0], StringComparison.OrdinalIgnoreCase)) okShare = true;
      if (!okShare || parts.Contains("..")) { Text(res, 400, "Not a NAS file."); return; }
      int size = 256; string sz;
      if (q.TryGetValue("size", out sz)) { int.TryParse(sz, out size); size = Math.Max(32, Math.Min(1600, size)); }
      string unc = "\\\\" + server + "\\" + string.Join("\\", parts.ToArray());
      if (!File.Exists(unc)) { Text(res, 404, "That file is not on the NAS."); return; }
      if (!busy.WaitOne(20000)) { Text(res, 503, "Busy, try again."); return; }
      byte[] jpg; bool timedOut;
      try { jpg = WithTimeout(unc, size, out timedOut); } finally { busy.Release(); }
      if (timedOut) { Log("Took too long, skipped: " + unc); Text(res, 504, "This file took too long."); return; }
      if (jpg == null) { Text(res, 404, "No preview for this kind of file."); return; }
      Send(res, 200, "image/jpeg", jpg);
    } catch (Exception e) {
      Log("Error for " + req.Url.PathAndQuery + ": " + e.Message);
      try { Text(res, 500, "The preview could not be made."); } catch { }
    } finally {
      try { res.Close(); } catch { }
    }
  }

  // Each preview is made on its own thread; if Windows (or the program that draws that kind of file)
  // hangs, we stop waiting after 10 seconds and leave that thread behind
  static byte[] WithTimeout(string path, int size, out bool timedOut) {
    byte[] result = null; Exception err = null;
    Thread t = new Thread(delegate () { try { result = Jpeg(path, size); } catch (Exception e) { err = e; } });
    t.SetApartmentState(ApartmentState.STA);
    t.IsBackground = true;
    t.Start();
    timedOut = !t.Join(timeoutMs);
    if (timedOut) return null;
    if (err != null) Log("No preview for " + path + ": " + err.Message);
    return result;
  }

  // A JPEG no bigger than size x size, or null when Windows has no picture for this kind of file
  public static byte[] Jpeg(string path, int size) {
    IShellItemImageFactory f;
    SHCreateItemFromParsingName(path, IntPtr.Zero, typeof(IShellItemImageFactory).GUID, out f);
    IntPtr hbm = IntPtr.Zero;
    try {
      SIZE s; s.cx = size; s.cy = size;
      int hr = f.GetImage(s, 0x8, out hbm);   // 0x8: a real preview only, not the file-type icon
      if (hr != 0 || hbm == IntPtr.Zero) return null;
      using (Bitmap src = ToBitmap(hbm))
      using (Bitmap flat = new Bitmap(src.Width, src.Height, PixelFormat.Format24bppRgb)) {
        using (Graphics g = Graphics.FromImage(flat)) { g.Clear(Color.White); g.DrawImage(src, new Rectangle(0, 0, src.Width, src.Height)); }
        ImageCodecInfo jpg = null;
        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpg = c;
        EncoderParameters ep = new EncoderParameters(1);
        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 85L);
        using (MemoryStream ms = new MemoryStream()) { flat.Save(ms, jpg, ep); return ms.ToArray(); }
      }
    } finally {
      if (hbm != IntPtr.Zero) DeleteObject(hbm);
      Marshal.ReleaseComObject(f);
    }
  }

  // Windows hands back a raw bitmap: copy it out the right way up, keeping see-through parts
  static Bitmap ToBitmap(IntPtr hbm) {
    DIBSECTION ds;
    if (GetObject(hbm, Marshal.SizeOf(typeof(DIBSECTION)), out ds) != 0 && ds.dsBm.bmBitsPixel == 32 && ds.dsBm.bmBits != IntPtr.Zero) {
      int w = ds.dsBm.bmWidth, h = ds.dsBm.bmHeight, stride = ds.dsBm.bmWidthBytes;
      byte[] buf = new byte[stride * h];
      Marshal.Copy(ds.dsBm.bmBits, buf, 0, buf.Length);
      bool alpha = false;
      for (int i = 3; i < buf.Length; i += 4) if (buf[i] != 0) { alpha = true; break; }
      PixelFormat pf = alpha ? PixelFormat.Format32bppPArgb : PixelFormat.Format32bppRgb;
      Bitmap bmp = new Bitmap(w, h, pf);
      BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, pf);
      bool bottomUp = ds.dsBmih.biHeight > 0;
      for (int y = 0; y < h; y++) Marshal.Copy(buf, (bottomUp ? h - 1 - y : y) * stride, IntPtr.Add(bd.Scan0, y * bd.Stride), w * 4);
      bmp.UnlockBits(bd);
      return bmp;
    }
    return Image.FromHbitmap(hbm);
  }
}
'@

[WpPreview]::Serve($port, [string]$cfg.server, [string[]]@($cfg.shares), [string]$cfg.appUser, [string]$cfg.appPass, $logFile)
