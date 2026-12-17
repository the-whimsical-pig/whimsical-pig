# The Whimsical Pig: NAS preview helper
#
# Runs on the always-on shop desktop next to rclone. It makes picture previews of files on the NAS
# the same way File Explorer makes thumbnails: photos (small and quick instead of the full file),
# PDFs, and CorelDRAW / Wilcom files when those programs are installed on this computer. The order
# app asks for them through the Cloudflare tunnel (nas-preview.thewhimsicalpig.com, locked to the app).
#
# Settings: nas-preview.json in the same folder. Runs as the Windows service "NASPreview" (NSSM).
# Log: nas-preview.log in the same folder.

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$cfg = Get-Content -Raw -LiteralPath (Join-Path $here 'nas-preview.json') | ConvertFrom-Json
$port = if ($cfg.port) { [int]$cfg.port } else { 8081 }
$shares = @($cfg.shares)
$expected = 'Basic ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("$($cfg.appUser):$($cfg.appPass)"))
$logFile = Join-Path $here 'nas-preview.log'
function Log($m) {
  try {
    if ((Test-Path -LiteralPath $logFile) -and (Get-Item -LiteralPath $logFile).Length -gt 2MB) { Remove-Item -LiteralPath $logFile }
    Add-Content -LiteralPath $logFile -Value ("{0:yyyy-MM-dd HH:mm:ss}  {1}" -f (Get-Date), $m)
  } catch {}
}

# Sign in to the NAS with its own login (a Windows service doesn't have anyone's saved NAS login)
function Connect-Nas {
  if (-not $cfg.nasUser) { return }
  try {
    & net.exe use "\\$($cfg.server)\IPC`$" /delete /y 2>&1 | Out-Null
    $out = & net.exe use "\\$($cfg.server)\IPC`$" "/user:$($cfg.nasUser)" "$($cfg.nasPass)" 2>&1
    Log ("NAS sign-in: " + (($out | Out-String).Trim()))
  } catch { Log ("NAS sign-in failed: " + $_.Exception.Message) }
}

Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;

public static class WpThumb {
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

function Send($res, [int]$status, [string]$type, [byte[]]$body) {
  $res.StatusCode = $status
  $res.ContentType = $type
  $res.ContentLength64 = $body.Length
  $res.OutputStream.Write($body, 0, $body.Length)
}
function SendText($res, [int]$status, [string]$text) { Send $res $status 'text/plain; charset=utf-8' ([Text.Encoding]::UTF8.GetBytes($text)) }

Connect-Nas
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://+:$port/")
$listener.Start()
Log "Preview helper started on port $port"

while ($listener.IsListening) {
  $ctx = $listener.GetContext()
  $req = $ctx.Request; $res = $ctx.Response
  try {
    if ($req.Headers['Authorization'] -ne $expected) {
      $res.AddHeader('WWW-Authenticate', 'Basic realm="NAS preview"')
      SendText $res 401 'Sign in with the wpapp login.'
      continue
    }
    $q = @{}
    foreach ($kv in ($req.Url.Query.TrimStart('?') -split '&')) {
      $pair = $kv -split '=', 2
      if ($pair[0]) { $q[[Uri]::UnescapeDataString($pair[0])] = if ($pair.Count -gt 1) { [Uri]::UnescapeDataString($pair[1]) } else { '' } }
    }
    if ($req.Url.AbsolutePath -eq '/ping') { SendText $res 200 'ok'; continue }
    if ($req.Url.AbsolutePath -ne '/thumb') { SendText $res 404 'Not here.'; continue }
    $parts = @(([string]$q['path']) -split '/' | Where-Object { $_ -ne '' })
    if ($parts.Count -lt 2 -or ($parts -contains '..') -or ($shares -notcontains $parts[0])) { SendText $res 400 'Not a NAS file.'; continue }
    $size = 256
    if ($q['size']) { $size = [Math]::Max(32, [Math]::Min(1600, [int]$q['size'])) }
    $unc = "\\$($cfg.server)\" + ($parts -join '\')
    if (-not (Test-Path -LiteralPath $unc)) {
      Connect-Nas
      if (-not (Test-Path -LiteralPath $unc)) { SendText $res 404 'That file is not on the NAS.'; continue }
    }
    $jpg = [WpThumb]::Jpeg($unc, $size)
    if ($null -eq $jpg) { SendText $res 404 'No preview for this kind of file.'; continue }
    Send $res 200 'image/jpeg' $jpg
  } catch {
    Log ("Error for " + $req.Url.PathAndQuery + ": " + $_.Exception.Message)
    try { SendText $res 500 'The preview could not be made.' } catch {}
  } finally {
    try { $res.Close() } catch {}
  }
}
