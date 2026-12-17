# The Whimsical Pig: NAS preview helper (version 5)
#
# Runs on the always-on shop desktop next to rclone. It makes picture previews of files on the NAS
# the same way File Explorer makes thumbnails: photos (small and quick instead of the full file),
# and any other file File Explorer can draw a picture of (CorelDRAW, Wilcom, ... when those programs
# are installed on this computer). Embroidery files (.EMB, .CST) and CorelDRAW files are drawn with the
# shop's own "EMB Thumbnails" add-on when it's installed for any user on this computer. The order app asks for them through the Cloudflare tunnel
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

# The EMB Thumbnails add-on is installed for one Windows user, and this helper runs as a service, so
# Windows won't hand it to us. Find it ourselves and keep a copy next to this script.
$embDll = $null
try {
  $src = if ($cfg.embDll) { Get-Item -LiteralPath ([string]$cfg.embDll) -Force -ErrorAction Stop } else {
    Get-ChildItem -Force -ErrorAction SilentlyContinue -Path 'C:\Users\*\AppData\Local\EMB Thumbnails\EmbThumbnails.dll',
      'C:\Users\*\AppData\Roaming\EMB Thumbnails\EmbThumbnails.dll', 'C:\Program Files\EMB Thumbnails\EmbThumbnails.dll' |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1 }
  $copy = Join-Path $here 'EmbThumbnails.dll'
  if ($src) {
    try { Copy-Item -LiteralPath $src.FullName -Destination $copy -Force } catch { Write-Log "Couldn't copy the EMB Thumbnails add-on: $($_.Exception.Message)" }
    Write-Log "Found the EMB Thumbnails add-on: $($src.FullName)"
  } else { Write-Log "EMB Thumbnails add-on not found (install it on this computer for EMB previews)." }
  if (Test-Path -LiteralPath $copy) { $embDll = $copy }
} catch { Write-Log "Looking for the EMB Thumbnails add-on failed: $($_.Exception.Message)" }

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
  [DllImport("gdi32.dll", EntryPoint = "GetObject")] static extern int GetObjectBm(IntPtr h, int c, out BITMAP bm);
  [DllImport("gdi32.dll")] static extern int GetDIBits(IntPtr hdc, IntPtr hbm, uint start, uint lines, byte[] bits, ref BITMAPINFOHEADER bi, uint usage);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);

  // The EMB Thumbnails add-on, used directly (the same way File Explorer uses it)
  [ComImport, Guid("00000001-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IClassFactory { [PreserveSig] int CreateInstance(IntPtr outer, ref Guid riid, out IntPtr ppv); [PreserveSig] int LockServer(bool lck); }
  [ComImport, Guid("b824b49d-22ac-4161-ac8a-9916e8fa3f7f"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IInitializeWithStream { [PreserveSig] int Initialize(IntPtr stream, int mode); }
  [ComImport, Guid("e357fccd-a995-4576-b01f-234630154e96"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IThumbnailProvider { [PreserveSig] int GetThumbnail(int cx, out IntPtr hbmp, out int alpha); }
  [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int GetClassObjectFn(ref Guid clsid, ref Guid iid, out IntPtr ppv);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr LoadLibrary(string path);
  [DllImport("kernel32.dll", CharSet = CharSet.Ansi)] static extern IntPtr GetProcAddress(IntPtr h, string name);
  [DllImport("shlwapi.dll")] static extern IntPtr SHCreateMemStream(byte[] data, int size);
  static GetClassObjectFn getClass;
  static Guid embClsid = new Guid("0678313A-B65C-412B-B332-4A248F11483E");

  // Returns null when it's ready, or what went wrong
  public static string UseEmbAddOn(string dll) {
    IntPtr h = LoadLibrary(dll);
    if (h == IntPtr.Zero) return "couldn't load it (Windows error " + Marshal.GetLastWin32Error() + (Environment.Is64BitProcess ? ", 64-bit" : ", 32-bit") + " helper)";
    IntPtr f = GetProcAddress(h, "DllGetClassObject");
    if (f == IntPtr.Zero) return "it isn't a preview add-on";
    getClass = (GetClassObjectFn)Marshal.GetDelegateForFunctionPointer(f, typeof(GetClassObjectFn));
    return null;
  }

  static IntPtr EmbPicture(string path, int size) {
    byte[] data = File.ReadAllBytes(path);
    Guid iidFactory = typeof(IClassFactory).GUID, iidUnknown = new Guid("00000000-0000-0000-C000-000000000046");
    IntPtr pf, pu;
    int hr = getClass(ref embClsid, ref iidFactory, out pf);
    if (hr != 0) throw new Exception("add-on said 0x" + hr.ToString("X8"));
    IClassFactory fac = (IClassFactory)Marshal.GetObjectForIUnknown(pf); Marshal.Release(pf);
    object obj = null; IntPtr stream = IntPtr.Zero;
    try {
      hr = fac.CreateInstance(IntPtr.Zero, ref iidUnknown, out pu);
      if (hr != 0) throw new Exception("add-on said 0x" + hr.ToString("X8"));
      obj = Marshal.GetObjectForIUnknown(pu); Marshal.Release(pu);
      stream = SHCreateMemStream(data, data.Length);
      if (stream == IntPtr.Zero) throw new Exception("out of memory");
      if (((IInitializeWithStream)obj).Initialize(stream, 0) != 0) return IntPtr.Zero;
      IntPtr hbm; int alpha;
      hr = ((IThumbnailProvider)obj).GetThumbnail(size, out hbm, out alpha);
      return hr == 0 ? hbm : IntPtr.Zero;
    } finally {
      if (stream != IntPtr.Zero) Marshal.Release(stream);
      if (obj != null) Marshal.ReleaseComObject(obj);
      Marshal.ReleaseComObject(fac);
    }
  }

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
    Log("Preview helper (v5) started on port " + port);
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
    IntPtr hbm = IntPtr.Zero;
    string ext = Path.GetExtension(path).ToLowerInvariant();
    if (getClass != null && (ext == ".emb" || ext == ".cst" || ext == ".cdr")) {
      try { hbm = EmbPicture(path, size); } catch (Exception e) { Log("EMB Thumbnails add-on had no picture for " + path + ": " + e.Message); }
    }
    if (hbm == IntPtr.Zero) hbm = ShellPicture(path, size);
    if (hbm == IntPtr.Zero) return null;
    try {
      using (Bitmap src = ToBitmap(hbm))
      using (Bitmap flat = new Bitmap(src.Width, src.Height, PixelFormat.Format24bppRgb)) {
        using (Graphics g = Graphics.FromImage(flat)) { g.Clear(Color.White); g.DrawImage(src, new Rectangle(0, 0, src.Width, src.Height)); }
        ImageCodecInfo jpg = null;
        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") jpg = c;
        EncoderParameters ep = new EncoderParameters(1);
        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 85L);
        using (MemoryStream ms = new MemoryStream()) { flat.Save(ms, jpg, ep); return ms.ToArray(); }
      }
    } finally { DeleteObject(hbm); }
  }

  // File Explorer's own picture of the file
  static IntPtr ShellPicture(string path, int size) {
    IShellItemImageFactory f;
    SHCreateItemFromParsingName(path, IntPtr.Zero, typeof(IShellItemImageFactory).GUID, out f);
    try {
      SIZE s; s.cx = size; s.cy = size;
      IntPtr hbm;
      int hr = f.GetImage(s, 0x8, out hbm);   // 0x8: a real preview only, not the file-type icon
      return hr == 0 ? hbm : IntPtr.Zero;
    } finally { Marshal.ReleaseComObject(f); }
  }

  // Windows hands back a raw bitmap. Ask Windows for its rows top to bottom (negative height), so it's never upside down
  // or flipped, whichever way the program that drew it stored them; see-through parts are kept.
  static Bitmap ToBitmap(IntPtr hbm) {
    BITMAP bm;
    if (GetObjectBm(hbm, Marshal.SizeOf(typeof(BITMAP)), out bm) == 0 || bm.bmWidth <= 0 || bm.bmHeight == 0) return Image.FromHbitmap(hbm);
    int w = bm.bmWidth, h = Math.Abs(bm.bmHeight);
    BITMAPINFOHEADER bi = new BITMAPINFOHEADER();
    bi.biSize = Marshal.SizeOf(typeof(BITMAPINFOHEADER)); bi.biWidth = w; bi.biHeight = -h; bi.biPlanes = 1; bi.biBitCount = 32; bi.biCompression = 0;
    byte[] buf = new byte[w * h * 4];
    IntPtr dc = GetDC(IntPtr.Zero);
    int got;
    try { got = GetDIBits(dc, hbm, 0, (uint)h, buf, ref bi, 0); } finally { ReleaseDC(IntPtr.Zero, dc); }
    if (got != h) return Image.FromHbitmap(hbm);
    bool alpha = false;
    if (bm.bmBitsPixel == 32) for (int i = 3; i < buf.Length; i += 4) if (buf[i] != 0) { alpha = true; break; }
    PixelFormat pf = alpha ? PixelFormat.Format32bppPArgb : PixelFormat.Format32bppRgb;
    Bitmap bmp = new Bitmap(w, h, pf);
    BitmapData bd = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.WriteOnly, pf);
    for (int y = 0; y < h; y++) Marshal.Copy(buf, y * w * 4, IntPtr.Add(bd.Scan0, y * bd.Stride), w * 4);
    bmp.UnlockBits(bd);
    return bmp;
  }
}
'@

if ($embDll) {
  $why = [WpPreview]::UseEmbAddOn($embDll)
  if ($why) { Write-Log "EMB Thumbnails add-on not used: $why" } else { Write-Log "EMB Thumbnails add-on ready." }
}
[WpPreview]::Serve($port, [string]$cfg.server, [string[]]@($cfg.shares), [string]$cfg.appUser, [string]$cfg.appPass, $logFile)
