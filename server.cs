using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Data;
using System.Data.SqlClient;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
#if TRAY_APP
using System.Drawing;
using System.Windows.Forms;
#endif

namespace CccdPhoneServer
{
    class Program
    {
        private static string _baseDir;
        private static string _uploadsDir;
        private static string _certsDir;
        private static string _logPath;
        private static string _qrLogPath;
        private static X509Certificate2 _serverCert;
        private static string _lanIp = "127.0.0.1";
        private static int _port = 567;
        private static readonly object _logLock = new object();
        private static readonly object _qrLogLock = new object();
        private static readonly object _customMapLock = new object();
        private static long _qrSeqId = 0;
        private static string _latestQrJson = "null";
        private static readonly string _sqlConnStr = @"Server=.\SQLEXPRESS;Database=GPLX_CDB_CSDT;Integrated Security=True;Connect Timeout=5;";

        private static readonly ConcurrentDictionary<Guid, BlockingCollection<byte[]>> _sseQueues = new ConcurrentDictionary<Guid, BlockingCollection<byte[]>>();
        private static readonly ConcurrentDictionary<string, string> _qrByFile = new ConcurrentDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        private static long _tempFileSeq = 0;
        private static readonly object _identityLock = new object();
        private static string _lastIdName = "";
        private static string _lastIdCC = "";
        private static DateTime _lastIdTime = DateTime.MinValue;

        private static void Log(string msg)
        {
            string line = "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] " + msg;
#if !TRAY_APP
            Console.WriteLine(line);
#endif
            try
            {
                lock (_logLock)
                {
                    if (File.Exists(_logPath) && new FileInfo(_logPath).Length > 1024 * 1024)
                    {
                        File.WriteAllText(_logPath, "");
                    }
                    File.AppendAllText(_logPath, line + Environment.NewLine, Encoding.UTF8);
                }
            }
            catch { }
        }

#if TRAY_APP
        [STAThread]
#endif
        static void Main(string[] args)
        {
#if !TRAY_APP
            Console.OutputEncoding = Encoding.UTF8;
#endif
            _baseDir = AppDomain.CurrentDomain.BaseDirectory;
            _uploadsDir = @"D:\GPLX\ID_Img";
            _certsDir = Path.Combine(_baseDir, "certs");
            _logPath = Path.Combine(_baseDir, "server.log");
            _qrLogPath = Path.Combine(_baseDir, "qr_log.csv");
            Directory.CreateDirectory(_uploadsDir);

            if (args.Length > 0)
            {
                int p;
                if (int.TryParse(args[0], out p) && p > 0 && p < 65536) _port = p;
            }

            bool createdNew;
            using (var mutex = new Mutex(true, @"Local\CCCD_HTTPS_Server_Mutex", out createdNew))
            {
                if (!createdNew)
                {
                    Log("Server da chay san tren port " + _port + ".");
#if TRAY_APP
                    try { Process.Start("https://localhost:" + _port + "/"); } catch { }
#endif
                    return;
                }

                string pfxPath = Path.Combine(_certsDir, "server.pfx");
                if (!File.Exists(pfxPath))
                {
                    Log("Khong tim thay chung chi: " + pfxPath);
                    Environment.Exit(1);
                }

                _serverCert = new X509Certificate2(pfxPath, "cccd1234", X509KeyStorageFlags.UserKeySet);
                _lanIp = DetectLanIp();

                var listener = TcpListener.Create(_port);
                listener.Start();

                Log("==================================================");
                Log("CCCD Phone-to-PC HTTPS Server dang chay!");
                Log("PC:         https://localhost:" + _port + "/");
                Log("Dien thoai: https://" + _lanIp + ":" + _port + "/mobile");
                Log("Luu anh:    " + _uploadsDir);
                Log("==================================================");

#if TRAY_APP
                var serverThread = new Thread(() => RunAcceptLoop(listener));
                serverThread.IsBackground = true;
                serverThread.Start();

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);

                var menu = new ContextMenuStrip();
                menu.Items.Add("Mở Web PC (https://localhost:" + _port + "/)")
                    .Click += (_, __) => { try { Process.Start("https://localhost:" + _port + "/"); } catch { } };
                menu.Items.Add("Copy link ĐT (https://" + _lanIp + ":" + _port + "/mobile)")
                    .Click += (_, __) => { try { Clipboard.SetText("https://" + _lanIp + ":" + _port + "/mobile"); } catch { } };
                menu.Items.Add("Mở thư mục ảnh (D:\\GPLX\\ID_Img)")
                    .Click += (_, __) => { try { Process.Start("explorer.exe", _uploadsDir); } catch { } };
                menu.Items.Add("Mở file log QR (qr_log.csv)")
                    .Click += (_, __) => { try { if (File.Exists(_qrLogPath)) Process.Start(_qrLogPath); else Process.Start("explorer.exe", _baseDir); } catch { } };
                menu.Items.Add(new ToolStripSeparator());
                menu.Items.Add("Thoát Server")
                    .Click += (_, __) =>
                    {
                        try { listener.Stop(); } catch { }
                        Application.Exit();
                    };

                using (var tray = new NotifyIcon())
                {
                    tray.Icon = SystemIcons.Shield;
                    tray.Text = "CCCD HTTPS Server (Port " + _port + ")";
                    tray.ContextMenuStrip = menu;
                    tray.Visible = true;
                    tray.DoubleClick += (_, __) => { try { Process.Start("https://localhost:" + _port + "/"); } catch { } };
                    Application.Run();
                }
#else
                RunAcceptLoop(listener);
#endif
            }
        }

        private static void RunAcceptLoop(TcpListener listener)
        {
            while (true)
            {
                try
                {
                    TcpClient client = listener.AcceptTcpClient();
                    Task.Run(() => HandleClient(client));
                }
                catch (Exception ex)
                {
                    Log("Accept stopped/error: " + ex.Message);
                    break;
                }
            }
        }

        private static string DetectLanIp()
        {
            string ipFile = Path.Combine(_certsDir, "ip.txt");
            if (File.Exists(ipFile))
            {
                string txt = File.ReadAllText(ipFile).Trim();
                if (!string.IsNullOrEmpty(txt)) return txt;
            }

            try
            {
                foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (ni.OperationalStatus != OperationalStatus.Up) continue;
                    if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    foreach (var ua in ni.GetIPProperties().UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily == AddressFamily.InterNetwork)
                        {
                            string ip = ua.Address.ToString();
                            if (!ip.StartsWith("127.") && !ip.StartsWith("169.254."))
                                return ip;
                        }
                    }
                }
            }
            catch { }
            return "127.0.0.1";
        }

        private static void HandleClient(TcpClient client)
        {
            client.ReceiveTimeout = 30000;
            client.SendTimeout = 30000;
            SslStream ssl = null;
            try
            {
                ssl = new SslStream(client.GetStream(), false);
                ssl.AuthenticateAsServer(_serverCert, false, SslProtocols.Tls12, false);

                string method, rawPath;
                Dictionary<string, string> headers;
                byte[] body;
                if (!ReadHttpRequest(ssl, out method, out rawPath, out headers, out body))
                {
                    ssl.Dispose();
                    client.Close();
                    return;
                }

                int qIdx = rawPath.IndexOf('?');
                string path = qIdx >= 0 ? rawPath.Substring(0, qIdx) : rawPath;
                Dictionary<string, string> query = ParseQueryString(qIdx >= 0 ? rawPath.Substring(qIdx + 1) : "");

                if (method == "OPTIONS")
                {
                    SendResponse(ssl, 204, "No Content", "text/plain", new byte[0]);
                }
                else if (method == "GET" && (path == "/" || path == "/pc" || path == "/pc.html"))
                {
                    ServeStaticFile(ssl, Path.Combine(_baseDir, "pc.html"), "text/html; charset=utf-8");
                }
                else if (method == "GET" && (path == "/mobile" || path == "/m" || path == "/mobile.html"))
                {
                    ServeStaticFile(ssl, Path.Combine(_baseDir, "mobile.html"), "text/html; charset=utf-8");
                }
                else if (method == "GET" && path == "/dvhc_map.json")
                {
                    ServeStaticFile(ssl, Path.Combine(_baseDir, "dvhc_map.json"), "application/json; charset=utf-8", false);
                }
                else if (method == "GET" && path.StartsWith("/lib/"))
                {
                    string rel = Uri.UnescapeDataString(path.Substring("/lib/".Length)).Replace('/', Path.DirectorySeparatorChar);
                    string libRoot = Path.GetFullPath(Path.Combine(_baseDir, "lib")) + Path.DirectorySeparatorChar;
                    string fullPath = string.IsNullOrEmpty(rel) ? "" : Path.GetFullPath(Path.Combine(libRoot, rel));
                    if (string.IsNullOrEmpty(fullPath) || !fullPath.StartsWith(libRoot, StringComparison.OrdinalIgnoreCase))
                    {
                        SendText(ssl, 400, "Bad Request", "Invalid lib filename");
                    }
                    else
                    {
                        string ext = Path.GetExtension(fullPath).ToLowerInvariant();
                        string mime = "application/octet-stream";
                        if (ext == ".js") mime = "application/javascript; charset=utf-8";
                        else if (ext == ".wasm") mime = "application/wasm";
                        else if (ext == ".gz") mime = "application/gzip";
                        bool noStore = Path.GetFileName(fullPath).Equals("qr_db.js", StringComparison.OrdinalIgnoreCase);
                        ServeStaticFile(ssl, fullPath, mime, noStore);
                    }
                }
                else if (method == "GET" && path == "/api/dvhc/custom")
                {
                    string customPath = Path.Combine(_baseDir, "dvhc_custom.json");
                    if (File.Exists(customPath))
                        SendText(ssl, 200, "OK", File.ReadAllText(customPath, Encoding.UTF8), "application/json; charset=utf-8");
                    else
                        SendText(ssl, 200, "OK", "{}", "application/json; charset=utf-8");
                }
                else if (method == "POST" && path == "/api/dvhc/learn")
                {
                    HandleDvhcLearn(ssl, body);
                }
                else if (method == "GET" && path == "/api/db/courses")
                {
                    HandleDbCourses(ssl);
                }
                else if (method == "GET" && path == "/api/db/next-sohoso")
                {
                    string maKh = query.ContainsKey("makh") ? query["makh"] : "";
                    HandleDbNextSoHoSo(ssl, maKh);
                }
                else if (method == "GET" && path == "/api/db/check-cccd")
                {
                    string maKh = query.ContainsKey("makh") ? query["makh"] : "";
                    string cccd = query.ContainsKey("cccd") ? query["cccd"] : "";
                    HandleDbCheckCccd(ssl, maKh, cccd);
                }
                else if (method == "POST" && path == "/api/db/insert")
                {
                    HandleDbInsert(ssl, body);
                }
                else if (method == "GET" && path == "/api/ocr/status")
                {
                    HandleOcrStatus(ssl);
                }
                else if (method == "POST" && path == "/api/ocr/front")
                {
                    HandleOcrFront(ssl, body);
                }
                else if (method == "POST" && path == "/api/qr/push")
                {
                    HandleQrPush(ssl, body);
                }
                else if (method == "GET" && path == "/api/qr/latest")
                {
                    string json;
                    lock (_qrLogLock) { json = "{\"ok\":true,\"event\":" + _latestQrJson + "}"; }
                    SendText(ssl, 200, "OK", json, "application/json; charset=utf-8");
                }
                else if (method == "GET" && path == "/api/qr/log")
                {
                    EnsureQrLogHeader();
                    byte[] bytes = File.ReadAllBytes(_qrLogPath);
                    var extra = new Dictionary<string, string>
                    {
                        { "Content-Disposition", "attachment; filename=\"qr_log.csv\"" },
                        { "Cache-Control", "no-store" }
                    };
                    SendResponse(ssl, 200, "OK", "text/csv; charset=utf-8", bytes, extra);
                }
                else if (method == "GET" && path == "/cert.cer")
                {
                    string cerPath = Path.Combine(_certsDir, "server.cer");
                    if (File.Exists(cerPath))
                    {
                        byte[] bytes = File.ReadAllBytes(cerPath);
                        var extra = new Dictionary<string, string>
                        {
                            { "Content-Disposition", "attachment; filename=\"cccd-local-cert.cer\"" }
                        };
                        SendResponse(ssl, 200, "OK", "application/x-x509-ca-cert", bytes, extra);
                    }
                    else
                    {
                        SendText(ssl, 404, "Not Found", "Cert not found");
                    }
                }
                else if (method == "GET" && path == "/api/info")
                {
                    string json = "{" +
                        "\"ip\":\"" + JsonEscape(_lanIp) + "\"," +
                        "\"port\":" + _port + "," +
                        "\"uploadsDir\":\"" + JsonEscape(_uploadsDir) + "\"," +
                        "\"mobileUrl\":\"https://" + JsonEscape(_lanIp) + ":" + _port + "/mobile\"," +
                        "\"pcUrl\":\"https://localhost:" + _port + "/\"," +
                        "\"pcLanUrl\":\"https://" + JsonEscape(_lanIp) + ":" + _port + "/\"" +
                        "}";
                    SendText(ssl, 200, "OK", json, "application/json; charset=utf-8");
                }
                else if (method == "GET" && path == "/api/photos")
                {
                    var files = new DirectoryInfo(_uploadsDir)
                        .GetFiles()
                        .Where(f => IsImageExt(f.Extension))
                        .OrderByDescending(f => f.LastWriteTimeUtc)
                        .Take(40)
                        .OrderBy(f => f.LastWriteTimeUtc)
                        .ToList();

                    var sb = new StringBuilder("[");
                    for (int i = 0; i < files.Count; i++)
                    {
                        if (i > 0) sb.Append(",");
                        string qrSaved;
                        _qrByFile.TryGetValue(files[i].Name, out qrSaved);
                        sb.Append(BuildPhotoJson(files[i].Name, files[i].Length, GuessSide(files[i].Name), qrSaved ?? "", files[i].LastWriteTimeUtc.Ticks));
                    }
                    sb.Append("]");
                    SendText(ssl, 200, "OK", sb.ToString(), "application/json; charset=utf-8");
                }
                else if (method == "POST" && path == "/api/photos/rename")
                {
                    HandlePhotoRename(ssl, body);
                }
                else if (method == "POST" && path == "/api/photos/save-card")
                {
                    HandlePhotoSaveCard(ssl, headers, body);
                }
                else if (method == "POST" && path == "/api/upload")
                {
                    if (body == null || body.Length == 0)
                    {
                        SendText(ssl, 400, "Bad Request", "{\"ok\":false,\"error\":\"Empty body\"}", "application/json; charset=utf-8");
                    }
                    else
                    {
                        string side = headers.ContainsKey("x-side") ? SanitizeToken(headers["x-side"]) : "mat_truoc";
                        if (string.IsNullOrEmpty(side)) side = "mat_truoc";

                        string ctype = headers.ContainsKey("content-type") ? headers["content-type"].ToLowerInvariant() : "image/jpeg";
                        string ext = ".jpg";
                        if (ctype.Contains("png")) ext = ".png";
                        else if (ctype.Contains("webp")) ext = ".webp";

                        string qrText = "";
                        if (headers.ContainsKey("x-qr-data") && !string.IsNullOrEmpty(headers["x-qr-data"]))
                        {
                            try
                            {
                                qrText = Encoding.UTF8.GetString(Convert.FromBase64String(headers["x-qr-data"].Trim()));
                            }
                            catch { }
                        }

                        bool noPrevId = headers.ContainsKey("x-no-prev-id") && headers["x-no-prev-id"] == "1";
                        string idName = "", idCC = "";
                        if (!string.IsNullOrEmpty(qrText) && qrText.Contains("|"))
                        {
                            string[] qrParts = qrText.Split('|');
                            if (qrParts.Length >= 3)
                            {
                                idCC = DigitsOnly(qrParts[0]);
                                idName = qrParts[2].Trim();
                                if (!string.IsNullOrEmpty(idName) && !string.IsNullOrEmpty(idCC))
                                {
                                    RememberIdentity(idName, idCC);
                                }
                            }
                        }
                        else if (!noPrevId && side.IndexOf("sau", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            TryGetRecentIdentity(out idName, out idCC);
                        }

                        string fileName;
                        if (!string.IsNullOrEmpty(idName) && !string.IsNullOrEmpty(idCC))
                        {
                            fileName = BuildFormattedPhotoName(idName, idCC, side, ext, DateTime.Now.ToString("yyyyMMdd"));
                        }
                        else
                        {
                            long seq = Interlocked.Increment(ref _tempFileSeq) % 1000;
                            fileName = DateTime.Now.ToString("yyyyMMdd_HHmmss_fff") + "_" + seq.ToString("D3") + "_" + side + ext;
                        }

                        string fullPath = Path.Combine(_uploadsDir, fileName);
                        bool existed = File.Exists(fullPath);
                        File.WriteAllBytes(fullPath, body);
                        long ver = File.GetLastWriteTimeUtc(fullPath).Ticks;
                        if (!string.IsNullOrEmpty(qrText)) _qrByFile[fileName] = qrText;

                        string photoJson = BuildPhotoJson(fileName, body.Length, side, qrText, ver);
                        BroadcastSseRaw("event: new_photo\ndata: " + photoJson + "\n\n");

                        Log((existed ? "Ghi de anh: " : "Nhan anh: ") + fileName + " (" + (body.Length / 1024) + " KB)");
                        SendText(ssl, 200, "OK", "{\"ok\":true,\"overwritten\":" + (existed ? "true" : "false") + ",\"file\":" + photoJson + "}", "application/json; charset=utf-8");
                    }
                }
                else if (method == "POST" && path == "/api/clear")
                {
                    // Chi xoa cac file tam chua dinh danh (yyyyMMdd_HHmmss_...), BAO VE tuyet doi anh da luu ten khach hang!
                    int deleted = 0;
                    foreach (var f in Directory.GetFiles(_uploadsDir))
                    {
                        string fn = Path.GetFileName(f);
                        if (IsTempFileName(fn))
                        {
                            try { File.Delete(f); deleted++; } catch { }
                        }
                    }
                    BroadcastSseRaw("event: cleared\ndata: {}\n\n");
                    SendText(ssl, 200, "OK", "{\"ok\":true,\"deletedTemp\":" + deleted + "}", "application/json; charset=utf-8");
                }
                else if (method == "GET" && path.StartsWith("/uploads/"))
                {
                    string name = Uri.UnescapeDataString(path.Substring("/uploads/".Length));
                    if (string.IsNullOrEmpty(name) || name.Contains("..") || name.Contains("/") || name.Contains("\\"))
                    {
                        SendText(ssl, 400, "Bad Request", "Invalid filename");
                    }
                    else
                    {
                        string fullPath = Path.Combine(_uploadsDir, name);
                        if (!File.Exists(fullPath))
                        {
                            SendText(ssl, 404, "Not Found", "Not found");
                        }
                        else
                        {
                            string mime = GetImageMime(Path.GetExtension(fullPath));
                            ServeStaticFile(ssl, fullPath, mime, true);
                        }
                    }
                }
                else if (method == "GET" && path == "/api/events")
                {
                    HandleSseClient(client, ssl);
                    return; // Giu ket noi mo cho SSE
                }
                else
                {
                    SendText(ssl, 404, "Not Found", "Not Found");
                }
            }
            catch (Exception ex)
            {
                if (!(ex is IOException))
                {
                    Console.Error.WriteLine("Request error: " + ex.Message);
                }
            }
            finally
            {
                try { if (ssl != null) ssl.Dispose(); } catch { }
                try { client.Close(); } catch { }
            }
        }

        private static void HandleSseClient(TcpClient client, SslStream ssl)
        {
            client.SendTimeout = 10000;
            var queue = new BlockingCollection<byte[]>(new ConcurrentQueue<byte[]>(), 64);
            Guid id = Guid.NewGuid();
            _sseQueues[id] = queue;
            try
            {
                byte[] headerBytes = Encoding.ASCII.GetBytes(
                    "HTTP/1.1 200 OK\r\n" +
                    "Content-Type: text/event-stream; charset=utf-8\r\n" +
                    "Cache-Control: no-cache\r\n" +
                    "Connection: keep-alive\r\n" +
                    "Access-Control-Allow-Origin: *\r\n\r\n" +
                    ": connected\n\n"
                );
                ssl.Write(headerBytes, 0, headerBytes.Length);
                ssl.Flush();

                byte[] pingBytes = Encoding.ASCII.GetBytes(": ping\n\n");
                while (true)
                {
                    byte[] msg;
                    if (!queue.TryTake(out msg, 15000))
                    {
                        msg = pingBytes;
                    }
                    ssl.Write(msg, 0, msg.Length);
                    ssl.Flush();
                }
            }
            catch { }
            finally
            {
                BlockingCollection<byte[]> removed;
                _sseQueues.TryRemove(id, out removed);
                try { queue.Dispose(); } catch { }
                try { ssl.Dispose(); } catch { }
                try { client.Close(); } catch { }
            }
        }

        private static void BroadcastSseRaw(string payload)
        {
            if (_sseQueues.IsEmpty) return;
            byte[] data = Encoding.UTF8.GetBytes(payload);
            foreach (var kv in _sseQueues.ToArray())
            {
                try { kv.Value.TryAdd(data); } catch { }
            }
        }

        private static bool ReadHttpRequest(
            Stream stream,
            out string method,
            out string rawPath,
            out Dictionary<string, string> headers,
            out byte[] body)
        {
            method = "";
            rawPath = "";
            headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            body = null;

            byte[] buffer = new byte[8192];
            using (var ms = new MemoryStream())
            {
                int headerEnd = -1;
                while (headerEnd < 0)
                {
                    int read = stream.Read(buffer, 0, buffer.Length);
                    if (read <= 0) return false;
                    ms.Write(buffer, 0, read);
                    if (ms.Length > 65536) return false;
                    headerEnd = FindHeaderEnd(ms.GetBuffer(), (int)ms.Length);
                }

                byte[] all = ms.GetBuffer();
                int totalLen = (int)ms.Length;
                string headerText = Encoding.ASCII.GetString(all, 0, headerEnd);
                string[] lines = headerText.Split(new[] { "\r\n" }, StringSplitOptions.None);
                if (lines.Length == 0) return false;

                string[] reqParts = lines[0].Split(' ');
                if (reqParts.Length < 2) return false;
                method = reqParts[0].ToUpperInvariant();
                rawPath = reqParts[1];

                for (int i = 1; i < lines.Length; i++)
                {
                    int colon = lines[i].IndexOf(':');
                    if (colon > 0)
                    {
                        string k = lines[i].Substring(0, colon).Trim().ToLowerInvariant();
                        string v = lines[i].Substring(colon + 1).Trim();
                        headers[k] = v;
                    }
                }

                int contentLength = 0;
                if (headers.ContainsKey("content-length"))
                {
                    int.TryParse(headers["content-length"], out contentLength);
                }
                if (contentLength < 0 || contentLength > 40 * 1024 * 1024) return false;

                if (contentLength > 0)
                {
                    body = new byte[contentLength];
                    int bodyStart = headerEnd + 4;
                    int already = Math.Min(contentLength, totalLen - bodyStart);
                    if (already > 0)
                    {
                        Buffer.BlockCopy(all, bodyStart, body, 0, already);
                    }
                    int offset = already;
                    while (offset < contentLength)
                    {
                        int r = stream.Read(body, offset, contentLength - offset);
                        if (r <= 0) return false;
                        offset += r;
                    }
                }
                else
                {
                    body = new byte[0];
                }
                return true;
            }
        }

        private static int FindHeaderEnd(byte[] buf, int len)
        {
            for (int i = 0; i <= len - 4; i++)
            {
                if (buf[i] == 13 && buf[i + 1] == 10 && buf[i + 2] == 13 && buf[i + 3] == 10)
                    return i;
            }
            return -1;
        }

        private static void ServeStaticFile(Stream ssl, string path, string contentType, bool noStore = true)
        {
            if (!File.Exists(path))
            {
                SendText(ssl, 404, "Not Found", "File not found: " + Path.GetFileName(path));
                return;
            }
            byte[] bytes = File.ReadAllBytes(path);
            var extra = noStore
                ? new Dictionary<string, string> { { "Cache-Control", "no-store" } }
                : new Dictionary<string, string> { { "Cache-Control", "public, max-age=3600" } };
            SendResponse(ssl, 200, "OK", contentType, bytes, extra);
        }

        private static void SendText(Stream ssl, int code, string reason, string text, string contentType = "text/plain; charset=utf-8")
        {
            SendResponse(ssl, code, reason, contentType, Encoding.UTF8.GetBytes(text));
        }

        private static void SendResponse(
            Stream ssl,
            int code,
            string reason,
            string contentType,
            byte[] body,
            Dictionary<string, string> extraHeaders = null)
        {
            var sb = new StringBuilder();
            sb.Append("HTTP/1.1 ").Append(code).Append(" ").Append(reason).Append("\r\n");
            sb.Append("Content-Type: ").Append(contentType).Append("\r\n");
            sb.Append("Content-Length: ").Append(body.Length).Append("\r\n");
            sb.Append("Access-Control-Allow-Origin: *\r\n");
            sb.Append("Access-Control-Allow-Headers: Content-Type, X-Side, X-Filename, X-QR-Data, X-HoTen, X-SoCC, X-Overwrite-Name, X-No-Prev-Id\r\n");
            sb.Append("Connection: close\r\n");
            if (extraHeaders != null)
            {
                foreach (var kv in extraHeaders)
                {
                    sb.Append(kv.Key).Append(": ").Append(kv.Value).Append("\r\n");
                }
            }
            sb.Append("\r\n");

            byte[] headerBytes = Encoding.ASCII.GetBytes(sb.ToString());
            ssl.Write(headerBytes, 0, headerBytes.Length);
            if (body.Length > 0)
            {
                ssl.Write(body, 0, body.Length);
            }
            ssl.Flush();
        }

        private static string BuildPhotoJson(string name, long size, string side, string qrText = "", long ver = 0)
        {
            return "{" +
                "\"name\":\"" + JsonEscape(name) + "\"," +
                "\"side\":\"" + JsonEscape(side) + "\"," +
                "\"size\":" + size + "," +
                "\"ver\":" + ver + "," +
                "\"url\":\"/uploads/" + Uri.EscapeDataString(name) + "\"," +
                "\"qr\":\"" + JsonEscape(qrText ?? "") + "\"" +
                "}";
        }

        private static string JsonEscape(string s)
        {
            if (s == null) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        private static string SanitizeToken(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder();
            foreach (char c in s)
            {
                if (char.IsLetterOrDigit(c) || c == '_' || c == '-') sb.Append(c);
            }
            return sb.ToString();
        }

        private static bool IsImageExt(string ext)
        {
            string e = ext.ToLowerInvariant();
            return e == ".jpg" || e == ".jpeg" || e == ".png" || e == ".webp";
        }

        private static string GuessSide(string name)
        {
            string low = (name ?? "").ToLowerInvariant();
            if (low.Contains("mat_truoc") || low.Contains("mat truoc") || low.Contains("mattruoc") || low.Contains("front")) return "mat_truoc";
            if (low.Contains("mat_sau") || low.Contains("mat sau") || low.Contains("matsau") || low.Contains("back")) return "mat_sau";
            return "cccd";
        }

        private static string DigitsOnly(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            var sb = new StringBuilder();
            foreach (char c in s) { if (char.IsDigit(c)) sb.Append(c); }
            return sb.ToString();
        }

        private static bool IsTempFileName(string name)
        {
            if (string.IsNullOrEmpty(name) || name.Length < 16) return false;
            // Matches yyyyMMdd_HHmmss_...
            for (int i = 0; i < 8; i++) if (!char.IsDigit(name[i])) return false;
            if (name[8] != '_') return false;
            for (int i = 9; i < 15; i++) if (!char.IsDigit(name[i])) return false;
            return name[15] == '_';
        }

        private static string RemoveDiacriticsTitleCase(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            string replaced = s.Trim().Replace('đ', 'd').Replace('Đ', 'D');
            string formD = replaced.Normalize(NormalizationForm.FormD);
            var sb = new StringBuilder();
            foreach (char ch in formD)
            {
                var cat = System.Globalization.CharUnicodeInfo.GetUnicodeCategory(ch);
                if (cat != System.Globalization.UnicodeCategory.NonSpacingMark)
                {
                    if (char.IsLetterOrDigit(ch) || ch == ' ') sb.Append(ch);
                }
            }
            string[] words = sb.ToString().Normalize(NormalizationForm.FormC)
                .Split(new[] { ' ' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < words.Length; i++)
            {
                string w = words[i].ToLowerInvariant();
                words[i] = char.ToUpperInvariant(w[0]) + (w.Length > 1 ? w.Substring(1) : "");
            }
            return string.Join(" ", words);
        }

        private static void RememberIdentity(string hoVaTen, string soCC)
        {
            lock (_identityLock)
            {
                _lastIdName = hoVaTen ?? "";
                _lastIdCC = soCC ?? "";
                _lastIdTime = DateTime.UtcNow;
            }
        }

        private static bool TryGetRecentIdentity(out string hoVaTen, out string soCC)
        {
            lock (_identityLock)
            {
                if (!string.IsNullOrEmpty(_lastIdName) && !string.IsNullOrEmpty(_lastIdCC) &&
                    (DateTime.UtcNow - _lastIdTime).TotalMinutes <= 3.0)
                {
                    hoVaTen = _lastIdName;
                    soCC = _lastIdCC;
                    return true;
                }
            }
            hoVaTen = "";
            soCC = "";
            return false;
        }

        private static bool IsValidYmd(string s)
        {
            if (string.IsNullOrEmpty(s) || s.Length != 8) return false;
            for (int i = 0; i < 8; i++) if (!char.IsDigit(s[i])) return false;
            int y = int.Parse(s.Substring(0, 4));
            int m = int.Parse(s.Substring(4, 2));
            int d = int.Parse(s.Substring(6, 2));
            return y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
        }

        private static string ExtractDateFromFileName(string name)
        {
            if (!string.IsNullOrEmpty(name))
            {
                string stem = Path.GetFileNameWithoutExtension(name);
                // Dinh dang moi: SoCC_Ho_Va_Ten_MatTruoc_yyyyMMdd
                if (stem.Length >= 9 && stem[stem.Length - 9] == '_')
                {
                    string tail = stem.Substring(stem.Length - 8);
                    if (IsValidYmd(tail)) return tail;
                }
                // Dinh dang file tam (yyyyMMdd_HHmmss_...) hoac dinh dang cu (yyyyMMdd- ...)
                if (stem.Length >= 9 && (stem[8] == '_' || stem[8] == '-'))
                {
                    string head = stem.Substring(0, 8);
                    if (IsValidYmd(head)) return head;
                }
            }
            return DateTime.Now.ToString("yyyyMMdd");
        }

        private static string FormatSideLabel(string side)
        {
            string low = (side ?? "").ToLowerInvariant();
            if (low.Contains("sau") || low.Contains("back")) return "MatSau";
            return "MatTruoc";
        }

        private static string BuildFormattedPhotoName(string hoVaTen, string soCC, string side, string ext, string dateStr)
        {
            string cleanName = RemoveDiacriticsTitleCase(hoVaTen).Replace(" ", "_");
            if (string.IsNullOrEmpty(cleanName)) cleanName = "ChuaRoTen";
            string cleanCC = DigitsOnly(soCC);
            if (string.IsNullOrEmpty(cleanCC)) cleanCC = "KhongSo";
            string sideLabel = FormatSideLabel(side);
            if (!IsValidYmd(dateStr)) dateStr = DateTime.Now.ToString("yyyyMMdd");
            if (string.IsNullOrEmpty(ext)) ext = ".jpg";

            // Cau truc: SoCC_Ho_Va_Ten_MatTruoc_yyyyMMdd.jpg (hoac MatSau) — trung ten se ghi de
            return cleanCC + "_" + cleanName + "_" + sideLabel + "_" + dateStr + ext;
        }

        private static void HandlePhotoRename(Stream ssl, byte[] body)
        {
            try
            {
                var d = ParseJsonBody(body);
                string oldName = GetStr(d, "oldName");
                string hoVaTen = GetStr(d, "hoVaTen");
                string soCC = GetStr(d, "soCC");
                string side = GetStr(d, "side", GuessSide(oldName));

                if (string.IsNullOrEmpty(oldName) || oldName.Contains("..") || oldName.Contains("/") || oldName.Contains("\\"))
                {
                    SendText(ssl, 400, "Bad Request", "{\"ok\":false,\"error\":\"Ten file khong hop le\"}", "application/json; charset=utf-8");
                    return;
                }
                if (string.IsNullOrEmpty(hoVaTen) || string.IsNullOrEmpty(soCC))
                {
                    SendText(ssl, 400, "Bad Request", "{\"ok\":false,\"error\":\"Thieu Ho Va Ten hoac So CC\"}", "application/json; charset=utf-8");
                    return;
                }

                RememberIdentity(hoVaTen, soCC);

                string oldPath = Path.Combine(_uploadsDir, oldName);
                if (!File.Exists(oldPath))
                {
                    SendText(ssl, 404, "Not Found", "{\"ok\":false,\"error\":\"Khong tim thay file goc\"}", "application/json; charset=utf-8");
                    return;
                }

                string dateStr = ExtractDateFromFileName(oldName);
                string ext = Path.GetExtension(oldName);
                string newName = BuildFormattedPhotoName(hoVaTen, soCC, side, ext, dateStr);
                string newPath = Path.Combine(_uploadsDir, newName);

                bool overwritten = false;
                if (!string.Equals(oldPath, newPath, StringComparison.OrdinalIgnoreCase))
                {
                    if (File.Exists(newPath))
                    {
                        File.Delete(newPath);
                        overwritten = true;
                    }
                    File.Move(oldPath, newPath);
                    string qrSaved;
                    if (_qrByFile.TryRemove(oldName, out qrSaved) && !string.IsNullOrEmpty(qrSaved))
                    {
                        _qrByFile[newName] = qrSaved;
                    }
                    Log((overwritten ? "Doi ten & ghi de anh: " : "Doi ten anh: ") + oldName + " -> " + newName);
                }

                long ver = File.GetLastWriteTimeUtc(newPath).Ticks;
                SendText(ssl, 200, "OK", SerializeJson(new
                {
                    ok = true,
                    oldName = oldName,
                    newName = newName,
                    overwritten = overwritten,
                    ver = ver,
                    url = "/uploads/" + Uri.EscapeDataString(newName)
                }), "application/json; charset=utf-8");
            }
            catch (Exception ex)
            {
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
        }

        private static void HandlePhotoSaveCard(Stream ssl, Dictionary<string, string> headers, byte[] body)
        {
            try
            {
                if (body == null || body.Length == 0)
                {
                    SendText(ssl, 400, "Bad Request", "{\"ok\":false,\"error\":\"Empty body\"}", "application/json; charset=utf-8");
                    return;
                }
                string hoVaTen = "";
                if (headers.ContainsKey("x-hoten") && !string.IsNullOrEmpty(headers["x-hoten"]))
                {
                    try { hoVaTen = Encoding.UTF8.GetString(Convert.FromBase64String(headers["x-hoten"].Trim())); } catch { }
                }
                string overwriteName = "";
                if (headers.ContainsKey("x-overwrite-name") && !string.IsNullOrEmpty(headers["x-overwrite-name"]))
                {
                    try { overwriteName = Encoding.UTF8.GetString(Convert.FromBase64String(headers["x-overwrite-name"].Trim())); } catch { }
                }
                if (overwriteName.Contains("..") || overwriteName.Contains("/") || overwriteName.Contains("\\")) overwriteName = "";

                string soCC = headers.ContainsKey("x-socc") ? DigitsOnly(headers["x-socc"]) : "";
                string side = headers.ContainsKey("x-side") ? SanitizeToken(headers["x-side"]) : "mat_truoc";

                string newName;
                if (!string.IsNullOrEmpty(hoVaTen) && !string.IsNullOrEmpty(soCC))
                {
                    RememberIdentity(hoVaTen, soCC);
                    string dateStr = ExtractDateFromFileName(overwriteName);
                    newName = BuildFormattedPhotoName(hoVaTen, soCC, side, ".jpg", dateStr);
                }
                else if (!string.IsNullOrEmpty(overwriteName))
                {
                    newName = overwriteName;
                }
                else
                {
                    long seq = Interlocked.Increment(ref _tempFileSeq) % 1000;
                    newName = DateTime.Now.ToString("yyyyMMdd_HHmmss_fff") + "_" + seq.ToString("D3") + "_" + side + ".jpg";
                }

                string fullPath = Path.Combine(_uploadsDir, newName);
                bool existed = File.Exists(fullPath);
                File.WriteAllBytes(fullPath, body);
                long ver = File.GetLastWriteTimeUtc(fullPath).Ticks;

                if (!string.IsNullOrEmpty(overwriteName) && !string.Equals(overwriteName, newName, StringComparison.OrdinalIgnoreCase))
                {
                    string oldPath = Path.Combine(_uploadsDir, overwriteName);
                    if (File.Exists(oldPath)) { try { File.Delete(oldPath); } catch { } }
                }

                Log((existed ? "Ghi de anh vao ID_Img: " : "Luu anh vao ID_Img: ") + newName + " (" + (body.Length / 1024) + " KB)");

                SendText(ssl, 200, "OK", SerializeJson(new
                {
                    ok = true,
                    overwritten = existed,
                    ver = ver,
                    file = new { name = newName, side = side, size = body.Length, ver = ver, url = "/uploads/" + Uri.EscapeDataString(newName) }
                }), "application/json; charset=utf-8");
            }
            catch (Exception ex)
            {
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
        }

        private static string GetImageMime(string ext)
        {
            switch (ext.ToLowerInvariant())
            {
                case ".png": return "image/png";
                case ".webp": return "image/webp";
                default: return "image/jpeg";
            }
        }

        // ==================== SQL SERVER & DVHC API ====================
        private static Dictionary<string, string> ParseQueryString(string qs)
        {
            var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (string.IsNullOrEmpty(qs)) return dict;
            foreach (var part in qs.Split('&'))
            {
                if (string.IsNullOrEmpty(part)) continue;
                int eq = part.IndexOf('=');
                if (eq >= 0)
                {
                    string k = Uri.UnescapeDataString(part.Substring(0, eq).Replace('+', ' '));
                    string v = Uri.UnescapeDataString(part.Substring(eq + 1).Replace('+', ' '));
                    dict[k] = v;
                }
            }
            return dict;
        }

        private static string SerializeJson(object obj)
        {
            var jss = new JavaScriptSerializer();
            jss.MaxJsonLength = 16 * 1024 * 1024;
            return jss.Serialize(obj);
        }

        private static Dictionary<string, object> ParseJsonBody(byte[] body)
        {
            if (body == null || body.Length == 0) return new Dictionary<string, object>();
            string text = Encoding.UTF8.GetString(body);
            var jss = new JavaScriptSerializer();
            return jss.Deserialize<Dictionary<string, object>>(text) ?? new Dictionary<string, object>();
        }

        private static string GetStr(Dictionary<string, object> d, string key, string def = "")
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return Convert.ToString(v).Trim();
            return def;
        }

        private static string Truncate(string s, int maxLen)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Length <= maxLen ? s : s.Substring(0, maxLen);
        }

        private static void HandleDvhcLearn(Stream ssl, byte[] body)
        {
            try
            {
                var req = ParseJsonBody(body);
                string key = GetStr(req, "key");
                string code = GetStr(req, "code");
                if (string.IsNullOrEmpty(key) || string.IsNullOrEmpty(code))
                {
                    SendText(ssl, 400, "Bad Request", "{\"ok\":false,\"error\":\"Thieu key hoac code\"}", "application/json; charset=utf-8");
                    return;
                }
                string customPath = Path.Combine(_baseDir, "dvhc_custom.json");
                lock (_customMapLock)
                {
                    var jss = new JavaScriptSerializer();
                    Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    if (File.Exists(customPath))
                    {
                        try
                        {
                            var loaded = jss.Deserialize<Dictionary<string, string>>(File.ReadAllText(customPath, Encoding.UTF8));
                            if (loaded != null) map = loaded;
                        }
                        catch { }
                    }
                    map[key] = code;
                    File.WriteAllText(customPath, jss.Serialize(map), Encoding.UTF8);
                }
                SendText(ssl, 200, "OK", "{\"ok\":true}", "application/json; charset=utf-8");
            }
            catch (Exception ex)
            {
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
        }

        private static string QueryNextSoHoSo(SqlConnection conn, string maKh)
        {
            using (var cmd = conn.CreateCommand())
            {
                cmd.CommandText = @"
SELECT ISNULL(MIN(STT), 1)
FROM dbo.STT
WHERE STT NOT IN (
    SELECT CONVERT(INT, SoHoSo)
    FROM dbo.NguoiLX_HoSo
    WHERE ISNUMERIC(SoHoSo) = 1 AND MaKhoaHoc = @MaKH
)";
                cmd.Parameters.AddWithValue("@MaKH", maKh);
                object val = cmd.ExecuteScalar();
                int nextNum = (val != null && val != DBNull.Value) ? Convert.ToInt32(val) : 1;
                return nextNum.ToString("D3");
            }
        }

        private static string QueryDefaultGiayTo(SqlConnection conn, string maKh)
        {
            var ids = new List<string>();
            using (var cmd = new SqlCommand("dbo.usp_QuangLA_PM4_ThuNhanHS_DSGiayTo", conn))
            {
                cmd.CommandType = CommandType.StoredProcedure;
                cmd.Parameters.AddWithValue("@p_MaKH", maKh);
                using (var rd = cmd.ExecuteReader())
                {
                    while (rd.Read())
                    {
                        ids.Add(Convert.ToString(rd["MaGT"]).Trim());
                    }
                }
            }
            return ids.Count > 0 ? string.Join(",", ids) + "," : "1,2,3,";
        }

        private static void HandleDbCourses(Stream ssl)
        {
            try
            {
                var list = new List<Dictionary<string, object>>();
                using (var conn = new SqlConnection(_sqlConnStr))
                {
                    conn.Open();
                    using (var cmd = new SqlCommand("dbo.usp_QuangLA_PM4_ThuNhanHS_DSKhoaHoc", conn))
                    {
                        cmd.CommandType = CommandType.StoredProcedure;
                        cmd.Parameters.AddWithValue("@p_MaKH", "");
                        using (var rd = cmd.ExecuteReader())
                        {
                            while (rd.Read())
                            {
                                var item = new Dictionary<string, object>();
                                item["KhoaHoc"] = Convert.ToString(rd["KhoaHoc"]);
                                item["MaKH"] = Convert.ToString(rd["MaKH"]).Trim();
                                item["TenKH"] = Convert.ToString(rd["TenKH"]).Trim();
                                item["HangGPLX"] = Convert.ToString(rd["HangGPLX"]).Trim();
                                item["HangDT"] = Convert.ToString(rd["HangDT"]).Trim();
                                item["NgayKG"] = Convert.ToString(rd["NgayKG"]);
                                item["NgayBG"] = Convert.ToString(rd["NgayBG"]);
                                item["TongSoHV"] = rd["TongSoHV"] != DBNull.Value ? Convert.ToInt32(rd["TongSoHV"]) : 0;
                                item["SoHV"] = rd["SoHV"] != DBNull.Value ? Convert.ToInt32(rd["SoHV"]) : 0;
                                list.Add(item);
                            }
                        }
                    }

                    foreach (var item in list)
                    {
                        string maKh = Convert.ToString(item["MaKH"]);
                        item["NextSoHoSo"] = QueryNextSoHoSo(conn, maKh);
                        item["GiayTo"] = QueryDefaultGiayTo(conn, maKh);
                    }
                }
                SendText(ssl, 200, "OK", SerializeJson(new { ok = true, courses = list }), "application/json; charset=utf-8");
            }
            catch (Exception ex)
            {
                Log("DB courses error: " + ex.Message);
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
        }

        private static void HandleDbNextSoHoSo(Stream ssl, string maKh)
        {
            if (string.IsNullOrEmpty(maKh))
            {
                SendText(ssl, 400, "Bad Request", "{\"ok\":false,\"error\":\"Thieu makh\"}", "application/json; charset=utf-8");
                return;
            }
            try
            {
                using (var conn = new SqlConnection(_sqlConnStr))
                {
                    conn.Open();
                    string nextSo = QueryNextSoHoSo(conn, maKh);
                    SendText(ssl, 200, "OK", SerializeJson(new { ok = true, soHoSo = nextSo }), "application/json; charset=utf-8");
                }
            }
            catch (Exception ex)
            {
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
        }

        private static void HandleDbCheckCccd(Stream ssl, string maKh, string cccd)
        {
            try
            {
                var matches = new List<Dictionary<string, object>>();
                bool existsInCourse = false;
                string cleanCccd = (cccd ?? "").Trim();
                if (!string.IsNullOrEmpty(cleanCccd))
                {
                    using (var conn = new SqlConnection(_sqlConnStr))
                    {
                        conn.Open();
                        using (var cmd = conn.CreateCommand())
                        {
                            cmd.CommandText = @"
SELECT lx.MaDK,
       ISNULL(lx.HoVaTen, N'') AS HoVaTen,
       ISNULL(hs.SoHoSo, '') AS SoHoSo,
       ISNULL(hs.MaKhoaHoc, '') AS MaKhoaHoc,
       ISNULL(kh.TenKH, N'') AS TenKH,
       ISNULL(hs.HangGPLX, '') AS HangGPLX,
       ISNULL(CONVERT(VARCHAR(10), hs.NgayNhanHSo, 103), '') AS NgayNhan
FROM dbo.NguoiLX lx
LEFT JOIN dbo.NguoiLX_HoSo hs ON lx.MaDK = hs.MaDK
LEFT JOIN dbo.KhoaHoc kh ON hs.MaKhoaHoc = kh.MaKH
WHERE lx.SoCMT = @cccd
ORDER BY hs.NgayNhanHSo DESC, lx.MaDK DESC";
                            cmd.Parameters.AddWithValue("@cccd", cleanCccd);
                            using (var rd = cmd.ExecuteReader())
                            {
                                while (rd.Read())
                                {
                                    string rowMaKH = Convert.ToString(rd["MaKhoaHoc"]).Trim();
                                    if (!string.IsNullOrEmpty(maKh) && string.Equals(rowMaKH, maKh.Trim(), StringComparison.OrdinalIgnoreCase))
                                    {
                                        existsInCourse = true;
                                    }
                                    matches.Add(new Dictionary<string, object>
                                    {
                                        { "maDK", Convert.ToString(rd["MaDK"]).Trim() },
                                        { "hoVaTen", Convert.ToString(rd["HoVaTen"]).Trim() },
                                        { "soHoSo", Convert.ToString(rd["SoHoSo"]).Trim() },
                                        { "maKhoaHoc", rowMaKH },
                                        { "tenKH", Convert.ToString(rd["TenKH"]).Trim() },
                                        { "hangGPLX", Convert.ToString(rd["HangGPLX"]).Trim() },
                                        { "ngayNhan", Convert.ToString(rd["NgayNhan"]).Trim() }
                                    });
                                }
                            }
                        }
                    }
                }
                SendText(ssl, 200, "OK", SerializeJson(new
                {
                    ok = true,
                    exists = matches.Count > 0,
                    count = matches.Count,
                    existsInCourse = existsInCourse,
                    matches = matches
                }), "application/json; charset=utf-8");
            }
            catch (Exception ex)
            {
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
        }

        private static int ExecuteInsertAllowDuplicateCccd(
            SqlConnection conn,
            string maKh, string maHangGplx, string hangDaoTao, string soHoSo, string nguoiNhan,
            string hoVaTen, string hoVaTenIn, string ngaySinh, string gioiTinh, string maQuocTich,
            string soCmt, string ngayCap, string noiCap, string maDvhcTT, string chiTietTT,
            string maDvhcCT, string chiTietCT, string giayTo, string ghiChu, string soCmndCu,
            out string newMaDK)
        {
            newMaDK = "";
            using (var cmd = conn.CreateCommand())
            {
                cmd.CommandText = @"
DECLARE @v_MaCSDT VARCHAR(6),
        @v_MaVPDK VARCHAR(6),
        @v_MaSoGTVT VARCHAR(6),
        @v_MaLoaiHs INT,
        @v_GiayCNSK BIT,
        @v_MaDK VARCHAR(25),
        @v_TTXuly VARCHAR(2),
        @v_IsCheckAnhCd NVARCHAR(50),
        @v_count INT,
        @v_sokmlx INT,
        @v_sonamlx INT;

SELECT @v_IsCheckAnhCd = RTRIM(LTRIM(GiaTriTS)) FROM dbo.QTHT_ThamSoHT WHERE TenTS = N'KIEM_TRA_ANH';
SET @v_TTXuly = CASE WHEN @v_IsCheckAnhCd = 'fpt@123' THEN '03' ELSE '01' END;
SET @p_out = 0;

SELECT @v_count = COUNT(0) FROM dbo.NguoiLX_HoSo WHERE MaKhoaHoc = @p_MaKH AND SoHoSo = @p_SoHoSo;
IF @v_count > 0 SET @p_out = -1;

SELECT @v_sonamlx = ThamNien, @v_sokmlx = KmLXAT
FROM dbo.DM_HangDT
WHERE MaHangDT IN (SELECT HangDT FROM dbo.KhoaHoc WHERE MaKH = @p_MaKH);
IF @p_out = 0 AND ISNULL(@v_sonamlx, 0) > 0 SET @p_out = -3;
IF @p_out = 0 AND ISNULL(@v_sokmlx, 0) > 0 SET @p_out = -4;

IF @p_out = 0
BEGIN
    SELECT @v_MaVPDK = GiaTriTS FROM dbo.QTHT_ThamSoHT WHERE TenTS = 'MA_VPDK';
    SELECT @v_MaLoaiHs = CASE
                             WHEN CHARINDEX('-', kh.HangDT) > 0 THEN 3
                             WHEN CHARINDEX('A', kh.HangGPLX) > 0 THEN 1
                             ELSE 2
                         END,
           @v_MaCSDT = kh.MaCSDT
    FROM dbo.KhoaHoc kh WHERE kh.MaKH = @p_MaKH;

    SELECT @v_MaSoGTVT = MaDVQL FROM dbo.DM_DonViGTVT WHERE MaDV = @v_MaCSDT;
    SET @v_GiayCNSK = CASE WHEN CHARINDEX('3,', @p_GiayTo) > 0 THEN 1 ELSE 0 END;

    DECLARE @v_HoDem NVARCHAR(30), @v_Ten NVARCHAR(20), @v_Pos INT;
    SET @v_Pos = CHARINDEX(' ', REVERSE(@p_HoVaTen));
    IF @v_Pos = 0
    BEGIN
        SET @v_Ten = LEFT(@p_HoVaTen, 20);
        SET @v_HoDem = N'';
    END
    ELSE
    BEGIN
        SET @v_Ten = LEFT(LTRIM(RTRIM(RIGHT(@p_HoVaTen, @v_Pos))), 20);
        SET @v_HoDem = LEFT(LTRIM(RTRIM(LEFT(@p_HoVaTen, LEN(@p_HoVaTen) - @v_Pos))), 30);
    END

    DECLARE @v_MaDVQL_TT VARCHAR(5), @v_MaDVQL_CT VARCHAR(5);
    SELECT @v_MaDVQL_TT = MaDVQL FROM dbo.DM_DVHC WHERE MaDvhc = @p_MaDVHC_TT AND TrangThai = 1;
    SELECT @v_MaDVQL_CT = MaDVQL FROM dbo.DM_DVHC WHERE MaDvhc = @p_MaDVHC_CT AND TrangThai = 1;

    BEGIN TRANSACTION;
    SET @v_MaDK = dbo.CreateNewMaDK(@v_MaVPDK);

    INSERT INTO dbo.NguoiLX
        (MaDK, DonViNhanHSo, HoDemNLX, TenNLX, HoVaTen, MaQuocTich, NgaySinh,
         NoiTT, NoiTT_MaDVHC, NoiTT_MaDVQL, NoiCT, NoiCT_MaDVHC, NoiCT_MaDVQL,
         SoCMT, NgayCapCMT, NoiCapCMT, TrangThai, GioiTinh, HoVaTenIn, SO_CMND_CU)
    VALUES
        (@v_MaDK, @v_MaVPDK, @v_HoDem, @v_Ten, @p_HoVaTen, @p_MaQuocTich, @p_NgaySinh,
         @p_ChiTiet_TT, @p_MaDVHC_TT, @v_MaDVQL_TT, @p_ChiTiet_CT, @p_MaDVHC_CT, @v_MaDVQL_CT,
         @p_SoCMT,
         CASE WHEN LEN(@p_NgayCap) = 8 THEN CONVERT(DATETIME, @p_NgayCap, 112) ELSE NULL END,
         @p_NoiCap, 1, @p_GioiTinh, @p_HoVaTenIn, @p_SO_CMND_CU);

    INSERT INTO dbo.NguoiLX_HoSo
        (MaDK, SoHoSo, MaCSDT, MaSoGTVT, MaDVNhanHSo, NgayNhanHSo, NguoiNhanHSo,
         MaLoaiHs, MaHTCap, TT_XuLy, SoGPLXDaCo, HangGPLXDaCo, NgayTTGPLXDaCo,
         NgayCapGPLXDaCo, NgayHHGPLXDaCo, DonViCapGPLXDaCo, NoiCapGPLXDaCo,
         HangGPLX, SoNamLX, SoKmLXAnToan, GiayCNSK, MaKhoaHoc, HangDaoTao,
         GhiChu, NguoiTao, TrangThai, CHON_IN_GPLX)
    VALUES
        (@v_MaDK, @p_SoHoSo, @v_MaCSDT, @v_MaSoGTVT, @v_MaVPDK, GETDATE(), @p_NguoiNhanHSo,
         @v_MaLoaiHs, dbo.usf_GetMaHTCapByLoaiHso(@v_MaLoaiHs, @v_MaDK), @v_TTXuly,
         '', '', '', '', '', '', N'',
         @p_MaHangGPLX, 0, 0, @v_GiayCNSK, @p_MaKH, @p_HangDaoTao,
         @p_GhiChu, @p_NguoiNhanHSo, 1, 1);

    INSERT INTO dbo.NguoiLXHS_GiayTo
    SELECT MaGT, @v_MaDK, @p_SoHoSo, TenGT, 1
    FROM dbo.DM_GiayTo
    WHERE CHARINDEX(CONVERT(VARCHAR, MaGT) + ',', @p_GiayTo) > 0;

    IF @@ERROR <> 0
    BEGIN
        ROLLBACK TRANSACTION;
        SET @p_out = -99;
    END
    ELSE
    BEGIN
        COMMIT TRANSACTION;
        SET @p_MaDK = @v_MaDK;
    END
END";
                var pOut = new SqlParameter("@p_out", SqlDbType.Int) { Direction = ParameterDirection.Output };
                var pMaDK = new SqlParameter("@p_MaDK", SqlDbType.VarChar, 25) { Direction = ParameterDirection.Output };
                cmd.Parameters.Add(pOut);
                cmd.Parameters.Add(pMaDK);
                cmd.Parameters.AddWithValue("@p_MaKH", maKh);
                cmd.Parameters.AddWithValue("@p_MaHangGPLX", maHangGplx);
                cmd.Parameters.AddWithValue("@p_HangDaoTao", hangDaoTao);
                cmd.Parameters.AddWithValue("@p_SoHoSo", soHoSo);
                cmd.Parameters.AddWithValue("@p_NguoiNhanHSo", nguoiNhan);
                cmd.Parameters.AddWithValue("@p_HoVaTen", hoVaTen);
                cmd.Parameters.AddWithValue("@p_HoVaTenIn", hoVaTenIn);
                cmd.Parameters.AddWithValue("@p_NgaySinh", ngaySinh);
                cmd.Parameters.AddWithValue("@p_GioiTinh", gioiTinh);
                cmd.Parameters.AddWithValue("@p_MaQuocTich", maQuocTich);
                cmd.Parameters.AddWithValue("@p_SoCMT", soCmt);
                cmd.Parameters.AddWithValue("@p_NgayCap", ngayCap);
                cmd.Parameters.AddWithValue("@p_NoiCap", noiCap);
                cmd.Parameters.AddWithValue("@p_MaDVHC_TT", maDvhcTT);
                cmd.Parameters.AddWithValue("@p_ChiTiet_TT", chiTietTT);
                cmd.Parameters.AddWithValue("@p_MaDVHC_CT", maDvhcCT);
                cmd.Parameters.AddWithValue("@p_ChiTiet_CT", chiTietCT);
                cmd.Parameters.AddWithValue("@p_GiayTo", giayTo);
                cmd.Parameters.AddWithValue("@p_GhiChu", ghiChu);
                cmd.Parameters.AddWithValue("@p_SO_CMND_CU", soCmndCu);

                cmd.ExecuteNonQuery();
                newMaDK = (pMaDK.Value != null && pMaDK.Value != DBNull.Value) ? Convert.ToString(pMaDK.Value) : "";
                return (pOut.Value != null && pOut.Value != DBNull.Value) ? Convert.ToInt32(pOut.Value) : -99;
            }
        }

        private static void HandleDbInsert(Stream ssl, byte[] body)
        {
            try
            {
                var d = ParseJsonBody(body);
                string maKh = GetStr(d, "maKH");
                string maHangGplx = GetStr(d, "maHangGPLX");
                string hangDaoTao = GetStr(d, "hangDaoTao", maHangGplx);
                string soHoSo = GetStr(d, "soHoSo");
                string hoVaTen = Truncate(GetStr(d, "hoVaTen").ToUpperInvariant(), 50);
                string hoVaTenIn = Truncate(GetStr(d, "hoVaTenIn", hoVaTen).ToUpperInvariant(), 25);
                string ngaySinh = GetStr(d, "ngaySinh"); // yyyyMMdd
                string gioiTinh = GetStr(d, "gioiTinh", "M"); // M / F
                string maQuocTich = GetStr(d, "maQuocTich", "VNM");
                string soCmt = Truncate(GetStr(d, "soCMT"), 20);
                string soCmndCu = Truncate(GetStr(d, "soCmndCu"), 20);
                string ngayCap = GetStr(d, "ngayCap"); // yyyyMMdd
                string noiCap = GetStr(d, "noiCap", "00");
                string maDvhcTT = GetStr(d, "maDVHC_TT");
                string chiTietTT = Truncate(GetStr(d, "chiTiet_TT"), 50);
                string maDvhcCT = GetStr(d, "maDVHC_CT", maDvhcTT);
                string chiTietCT = Truncate(GetStr(d, "chiTiet_CT"), 50);
                string giayTo = GetStr(d, "giayTo", "1,2,3,");
                string ghiChu = Truncate(GetStr(d, "ghiChu"), 255);
                string nguoiNhan = Truncate(GetStr(d, "nguoiNhanHSo"), 50);

                if (string.IsNullOrEmpty(maKh) || string.IsNullOrEmpty(hoVaTen) || string.IsNullOrEmpty(soCmt) ||
                    string.IsNullOrEmpty(ngaySinh) || string.IsNullOrEmpty(maDvhcTT) || string.IsNullOrEmpty(maDvhcCT))
                {
                    SendText(ssl, 400, "Bad Request", SerializeJson(new { ok = false, error = "Thiếu thông tin bắt buộc (Khóa học, Họ tên, CCCD, Ngày sinh hoặc ĐVHC 2 cấp)." }), "application/json; charset=utf-8");
                    return;
                }

                using (var conn = new SqlConnection(_sqlConnStr))
                {
                    conn.Open();
                    if (string.IsNullOrEmpty(soHoSo))
                    {
                        soHoSo = QueryNextSoHoSo(conn, maKh);
                    }
                    else
                    {
                        int n;
                        if (int.TryParse(soHoSo, out n)) soHoSo = n.ToString("D3");
                    }

                    using (var cmd = new SqlCommand("dbo.usp_QuangLA_PM4_ThuNhanHS_ThemMoiCapNhat", conn))
                    {
                        cmd.CommandType = CommandType.StoredProcedure;

                        var pOut = new SqlParameter("@p_out", SqlDbType.Int) { Direction = ParameterDirection.Output };
                        var pMaDK = new SqlParameter("@p_MaDK", SqlDbType.VarChar, 25) { Direction = ParameterDirection.InputOutput, Value = "" };
                        cmd.Parameters.Add(pOut);
                        cmd.Parameters.AddWithValue("@p_MaKH", maKh);
                        cmd.Parameters.AddWithValue("@p_MaHangGPLX", maHangGplx);
                        cmd.Parameters.AddWithValue("@p_HangDaoTao", hangDaoTao);
                        cmd.Parameters.Add(pMaDK);
                        cmd.Parameters.AddWithValue("@p_SoHoSo", soHoSo);
                        cmd.Parameters.AddWithValue("@p_NguoiNhanHSo", nguoiNhan);
                        cmd.Parameters.AddWithValue("@p_HoVaTen", hoVaTen);
                        cmd.Parameters.AddWithValue("@p_HoVaTenIn", hoVaTenIn);
                        cmd.Parameters.AddWithValue("@p_NgaySinh", ngaySinh);
                        cmd.Parameters.AddWithValue("@p_GioiTinh", gioiTinh);
                        cmd.Parameters.AddWithValue("@p_MaQuocTich", maQuocTich);
                        cmd.Parameters.AddWithValue("@p_SoCMT", soCmt);
                        cmd.Parameters.AddWithValue("@p_NgayCap", ngayCap);
                        cmd.Parameters.AddWithValue("@p_NoiCap", noiCap);
                        cmd.Parameters.AddWithValue("@p_MaDVHC_TT", maDvhcTT);
                        cmd.Parameters.AddWithValue("@p_ChiTiet_TT", chiTietTT);
                        cmd.Parameters.AddWithValue("@p_MaDVHC_CT", maDvhcCT);
                        cmd.Parameters.AddWithValue("@p_ChiTiet_CT", chiTietCT);
                        cmd.Parameters.AddWithValue("@p_SoNamLX", 0);
                        cmd.Parameters.AddWithValue("@p_SoKmLX", 0);
                        cmd.Parameters.AddWithValue("@p_GiayTo", giayTo);
                        cmd.Parameters.AddWithValue("@p_SoGPLXDaCo", "");
                        cmd.Parameters.AddWithValue("@p_HangGPLXDaCo", "");
                        cmd.Parameters.AddWithValue("@p_NgayTTGPLXDaCo", "");
                        cmd.Parameters.AddWithValue("@p_NgayCapGPLXDaCo", "");
                        cmd.Parameters.AddWithValue("@p_NgayHHGPLXDaCo", "");
                        cmd.Parameters.AddWithValue("@p_DVCapGPLXDaCo", "");
                        cmd.Parameters.AddWithValue("@p_NoiCapGPLXDaCo", "");
                        cmd.Parameters.AddWithValue("@p_GhiChu", ghiChu);
                        cmd.Parameters.AddWithValue("@p_SO_CMND_CU", soCmndCu);
                        cmd.Parameters.AddWithValue("@p_CHON_IN_GPLX", 1);

                        cmd.ExecuteNonQuery();

                        int code = (pOut.Value != null && pOut.Value != DBNull.Value) ? Convert.ToInt32(pOut.Value) : -99;
                        string newMaDK = (pMaDK.Value != null && pMaDK.Value != DBNull.Value) ? Convert.ToString(pMaDK.Value) : "";
                        bool allowedDuplicate = false;

                        // Neu SP tra -2 (trung CCCD trong cung khoa) -> van cho luu binh thuong theo yeu cau
                        if (code == -2)
                        {
                            code = ExecuteInsertAllowDuplicateCccd(
                                conn, maKh, maHangGplx, hangDaoTao, soHoSo, nguoiNhan,
                                hoVaTen, hoVaTenIn, ngaySinh, gioiTinh, maQuocTich,
                                soCmt, ngayCap, noiCap, maDvhcTT, chiTietTT,
                                maDvhcCT, chiTietCT, giayTo, ghiChu, soCmndCu,
                                out newMaDK);
                            allowedDuplicate = (code == 0);
                        }

                        if (code == 0)
                        {
                            string nextSo = QueryNextSoHoSo(conn, maKh);
                            Log("DB INSERT OK" + (allowedDuplicate ? " (DUP-CCCD)" : "") + ": MaDK=" + newMaDK + " SoHoSo=" + soHoSo + " CCCD=" + soCmt + " HoTen=" + hoVaTen);
                            SendText(ssl, 200, "OK", SerializeJson(new
                            {
                                ok = true,
                                code = 0,
                                duplicateAllowed = allowedDuplicate,
                                maDK = newMaDK,
                                soHoSo = soHoSo,
                                nextSoHoSo = nextSo,
                                message = allowedDuplicate
                                    ? "Đã lưu hồ sơ " + soHoSo + " (" + newMaDK + ") thành công! (Lưu ý: CCCD trùng trong khóa)"
                                    : "Đã lưu hồ sơ " + soHoSo + " (" + newMaDK + ") thành công!"
                            }), "application/json; charset=utf-8");
                        }
                        else
                        {
                            string msg = "Lỗi lưu DB (mã " + code + ")";
                            if (code == -1) msg = "Trùng Số hồ sơ (" + soHoSo + ") trong khóa " + maKh + "!";
                            else if (code == -2) msg = "Số CCCD " + soCmt + " đã có trong khóa " + maKh + "!";
                            else if (code == -3) msg = "Thâm niên lái xe không đủ theo yêu cầu hạng đào tạo.";
                            else if (code == -4) msg = "Số km lái xe an toàn không đủ theo yêu cầu hạng đào tạo.";

                            SendText(ssl, 409, "Conflict", SerializeJson(new { ok = false, code = code, error = msg }), "application/json; charset=utf-8");
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                Log("DB INSERT ERROR: " + ex.Message);
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
        }

        // ==================== TIER 4A: WINDOWS.MEDIA.OCR (NATIVE WINRT) ====================
        private static T AwaitWinRt<T>(Windows.Foundation.IAsyncOperation<T> op)
        {
            var done = new ManualResetEventSlim(false);
            op.Completed = (info, status) => done.Set();
            if (op.Status == Windows.Foundation.AsyncStatus.Started)
            {
                if (!done.Wait(15000)) throw new TimeoutException("Windows OCR timeout");
            }
            if (op.Status == Windows.Foundation.AsyncStatus.Error) throw op.ErrorCode;
            return op.GetResults();
        }

        private static Windows.Media.Ocr.OcrEngine CreatePreferredOcrEngine(out string langTag, out bool hasVi, out List<string> allLangs)
        {
            allLangs = new List<string>();
            Windows.Globalization.Language viLang = null;
            Windows.Globalization.Language fallbackLang = null;

            foreach (var lang in Windows.Media.Ocr.OcrEngine.AvailableRecognizerLanguages)
            {
                string tag = lang.LanguageTag ?? "";
                allLangs.Add(tag);
                if (tag.StartsWith("vi", StringComparison.OrdinalIgnoreCase) && viLang == null)
                    viLang = lang;
                if (fallbackLang == null)
                    fallbackLang = lang;
            }

            hasVi = (viLang != null);
            var chosen = viLang ?? fallbackLang;
            if (chosen == null)
            {
                langTag = "";
                return null;
            }
            langTag = chosen.LanguageTag;
            return Windows.Media.Ocr.OcrEngine.TryCreateFromLanguage(chosen);
        }

        private static void HandleOcrStatus(Stream ssl)
        {
            try
            {
                string langTag;
                bool hasVi;
                List<string> allLangs;
                CreatePreferredOcrEngine(out langTag, out hasVi, out allLangs);
                SendText(ssl, 200, "OK", SerializeJson(new
                {
                    ok = true,
                    hasVietnamese = hasVi,
                    activeLang = langTag,
                    languages = allLangs
                }), "application/json; charset=utf-8");
            }
            catch (Exception ex)
            {
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
        }

        private static void HandleOcrFront(Stream ssl, byte[] body)
        {
            if (body == null || body.Length == 0)
            {
                SendText(ssl, 400, "Bad Request", "{\"ok\":false,\"error\":\"Empty image\"}", "application/json; charset=utf-8");
                return;
            }
            string tmpPath = Path.Combine(Path.GetTempPath(), "cccd_ocr_" + Guid.NewGuid().ToString("N") + ".jpg");
            try
            {
                string langTag;
                bool hasVi;
                List<string> allLangs;
                var engine = CreatePreferredOcrEngine(out langTag, out hasVi, out allLangs);
                if (engine == null)
                {
                    SendText(ssl, 500, "Error", "{\"ok\":false,\"error\":\"Chưa có ngôn ngữ Windows OCR nào trên máy.\"}", "application/json; charset=utf-8");
                    return;
                }

                File.WriteAllBytes(tmpPath, body);
                var sf = AwaitWinRt(Windows.Storage.StorageFile.GetFileFromPathAsync(tmpPath));
                using (var stream = AwaitWinRt(sf.OpenAsync(Windows.Storage.FileAccessMode.Read)))
                {
                    var decoder = AwaitWinRt(Windows.Graphics.Imaging.BitmapDecoder.CreateAsync(stream));
                    using (var bitmap = AwaitWinRt(decoder.GetSoftwareBitmapAsync()))
                    {
                        var result = AwaitWinRt(engine.RecognizeAsync(bitmap));
                        var lines = new List<string>();
                        foreach (var line in result.Lines)
                        {
                            string t = (line.Text ?? "").Trim();
                            if (!string.IsNullOrEmpty(t)) lines.Add(t);
                        }
                        SendText(ssl, 200, "OK", SerializeJson(new
                        {
                            ok = true,
                            lang = langTag,
                            hasVietnamese = hasVi,
                            lines = lines,
                            text = result.Text ?? ""
                        }), "application/json; charset=utf-8");
                    }
                }
            }
            catch (Exception ex)
            {
                Log("Windows OCR error: " + ex.Message);
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
            finally
            {
                try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
            }
        }

        // ==================== LIVE QR PUSH & CSV LOGGING ====================
        private static string CsvEscape(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            if (s.Contains(",") || s.Contains("\"") || s.Contains("\n") || s.Contains("\r"))
                return "\"" + s.Replace("\"", "\"\"") + "\"";
            return s;
        }

        private static void EnsureQrLogHeader()
        {
            lock (_qrLogLock)
            {
                if (!File.Exists(_qrLogPath))
                {
                    byte[] bom = new byte[] { 0xEF, 0xBB, 0xBF };
                    string header = "ThoiGian,ThietBi,SoCCCD,SoCMNDCu,HoVaTen,NgaySinh,GioiTinh,DiaChiGoc,NgayCap,RawQR" + Environment.NewLine;
                    byte[] headerBytes = Encoding.UTF8.GetBytes(header);
                    using (var fs = new FileStream(_qrLogPath, FileMode.Create, FileAccess.Write))
                    {
                        fs.Write(bom, 0, bom.Length);
                        fs.Write(headerBytes, 0, headerBytes.Length);
                    }
                }
            }
        }

        private static void HandleQrPush(Stream ssl, byte[] body)
        {
            try
            {
                var d = ParseJsonBody(body);
                string qr = GetStr(d, "qr");
                string device = Truncate(GetStr(d, "device", "Phone"), 80);
                string silentStr = GetStr(d, "silent");
                bool silent = silentStr == "1" || silentStr.Equals("true", StringComparison.OrdinalIgnoreCase);
                if (string.IsNullOrEmpty(qr))
                {
                    SendText(ssl, 400, "Bad Request", "{\"ok\":false,\"error\":\"Thieu noi dung qr\"}", "application/json; charset=utf-8");
                    return;
                }

                string[] parts = qr.Split('|');
                string soCC = parts.Length > 0 ? DigitsOnly(parts[0]) : "";
                string soCmndCu = parts.Length > 1 ? DigitsOnly(parts[1]) : "";
                string hoTen = parts.Length > 2 ? parts[2].Trim() : "";
                string ngaySinh = parts.Length > 3 ? parts[3].Trim() : "";
                string gioiTinh = parts.Length > 4 ? parts[4].Trim() : "";
                string diaChi = parts.Length > 5 ? parts[5].Trim() : "";
                string ngayCap = parts.Length > 6 ? parts[6].Trim() : "";

                if (!silent && !string.IsNullOrEmpty(hoTen) && !string.IsNullOrEmpty(soCC))
                {
                    RememberIdentity(hoTen, soCC);
                }

                string nowStr = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss");
                long id;
                string evtJson;
                lock (_qrLogLock)
                {
                    EnsureQrLogHeader();
                    string csvLine = string.Join(",", new[] {
                        CsvEscape(nowStr),
                        CsvEscape(device),
                        CsvEscape(soCC),
                        CsvEscape(soCmndCu),
                        CsvEscape(hoTen),
                        CsvEscape(ngaySinh),
                        CsvEscape(gioiTinh),
                        CsvEscape(diaChi),
                        CsvEscape(ngayCap),
                        CsvEscape(qr)
                    }) + Environment.NewLine;
                    File.AppendAllText(_qrLogPath, csvLine, Encoding.UTF8);

                    id = Interlocked.Increment(ref _qrSeqId);
                    evtJson = SerializeJson(new
                    {
                        id = id,
                        time = nowStr,
                        device = device,
                        qr = qr,
                        soCC = soCC,
                        hoVaTen = hoTen
                    });
                    if (!silent) _latestQrJson = evtJson;
                }

                if (silent)
                {
                    Log("LOG [" + device + "]: " + soCC + " | " + hoTen);
                }
                else
                {
                    Log("QR LIVE [" + device + "]: " + soCC + " | " + hoTen);
                    BroadcastSseRaw("event: qr_scanned\ndata: " + evtJson + "\n\n");
                }
                SendText(ssl, 200, "OK", "{\"ok\":true,\"event\":" + evtJson + "}", "application/json; charset=utf-8");
            }
            catch (Exception ex)
            {
                Log("QR PUSH ERROR: " + ex.Message);
                SendText(ssl, 500, "Error", SerializeJson(new { ok = false, error = ex.Message }), "application/json; charset=utf-8");
            }
        }
    }
}
