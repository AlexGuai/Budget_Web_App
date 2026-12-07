# Avvia un piccolo server HTTP locale su http://localhost:8080 (zero dipendenze)
param(
    [int]$Port = 8080
)

$Root = $PSScriptRoot
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
$listener.Start()

Write-Host "EuroBudget Web avviato su http://localhost:$Port/" -ForegroundColor Green
Write-Host "Premi CTRL+C per fermare il server." -ForegroundColor Gray

$mimeTypes = @{
    ".html" = "text/html; charset=utf-8"
    ".css"  = "text/css; charset=utf-8"
    ".js"   = "application/javascript; charset=utf-8"
    ".json" = "application/json; charset=utf-8"
    ".wasm" = "application/wasm"
    ".svg"  = "image/svg+xml"
    ".png"  = "image/png"
    ".ico"  = "image/x-icon"
    ".db"   = "application/octet-stream"
    ".sqlite" = "application/octet-stream"
}

try {
    while ($listener.IsListening) {
        $ctx = $listener.GetContext()
        $reqPath = $ctx.Request.Url.AbsolutePath

        # Proxy locale sicuro verso Notion API (risolve CORS del browser)
        if ($reqPath.StartsWith("/api/notion/")) {
            $notionPath = $reqPath.Substring("/api/notion".Length) + $ctx.Request.Url.Query
            $notionUrl = "https://api.notion.com/v1$notionPath"
            $method = $ctx.Request.HttpMethod
            $reqHeaders = @{
                "Authorization"  = $ctx.Request.Headers["Authorization"]
                "Notion-Version" = if ($ctx.Request.Headers["Notion-Version"]) { $ctx.Request.Headers["Notion-Version"] } else { "2022-06-28" }
            }
            $bodyStr = $null
            if ($ctx.Request.HasEntityBody) {
                $reader = New-Object System.IO.StreamReader($ctx.Request.InputStream, $ctx.Request.ContentEncoding)
                $bodyStr = $reader.ReadToEnd()
                $reader.Close()
            }
            try {
                [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
                $params = @{ Uri = $notionUrl; Method = $method; Headers = $reqHeaders; ContentType = "application/json; charset=utf-8"; UseBasicParsing = $true }
                if ($bodyStr) { $params.Body = [System.Text.Encoding]::UTF8.GetBytes($bodyStr) }
                $resp = Invoke-WebRequest @params
                $outBytes = [System.Text.Encoding]::UTF8.GetBytes($resp.Content)
                $ctx.Response.StatusCode = [int]$resp.StatusCode
                $ctx.Response.ContentType = "application/json; charset=utf-8"
                $ctx.Response.OutputStream.Write($outBytes, 0, $outBytes.Length)
            } catch {
                $statusCode = 500
                $errBody = "{""message"":""Errore proxy Notion""}"
                if ($_.Exception.Response) {
                    $statusCode = [int]$_.Exception.Response.StatusCode
                    $sr = New-Object System.IO.StreamReader($_.Exception.Response.GetResponseStream())
                    $errBody = $sr.ReadToEnd()
                    $sr.Close()
                }
                $outBytes = [System.Text.Encoding]::UTF8.GetBytes($errBody)
                $ctx.Response.StatusCode = $statusCode
                $ctx.Response.ContentType = "application/json; charset=utf-8"
                $ctx.Response.OutputStream.Write($outBytes, 0, $outBytes.Length)
            }
            $ctx.Response.OutputStream.Close()
            continue
        }

        if ($reqPath -eq "/") { $reqPath = "/index.html" }
        $relPath = $reqPath.TrimStart("/").Replace("/", "\")
        $fullPath = Join-Path $Root $relPath

        if ((Test-Path $fullPath) -and -not (Get-Item $fullPath).PSIsContainer) {
            $ext = [System.IO.Path]::GetExtension($fullPath).ToLower()
            $mime = if ($mimeTypes.ContainsKey($ext)) { $mimeTypes[$ext] } else { "application/octet-stream" }
            $bytes = [System.IO.File]::ReadAllBytes($fullPath)
            $ctx.Response.ContentType = $mime
            $ctx.Response.ContentLength64 = $bytes.Length
            $ctx.Response.OutputStream.Write($bytes, 0, $bytes.Length)
        } else {
            $ctx.Response.StatusCode = 404
            $msg = [System.Text.Encoding]::UTF8.GetBytes("404 Not Found")
            $ctx.Response.OutputStream.Write($msg, 0, $msg.Length)
        }
        $ctx.Response.OutputStream.Close()
    }
} finally {
    $listener.Stop()
}
