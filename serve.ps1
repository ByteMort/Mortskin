# Serves the web/ folder to this computer only (localhost). Accepts GET requests only and never writes a file.
param([int]$Port = 8123, [switch]$NoOpen)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'web')) + [IO.Path]::DirectorySeparatorChar
$types = @{ '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'; '.css' = 'text/css; charset=utf-8'; '.wasm' = 'application/wasm' }
$listener = New-Object Net.HttpListener
$listener.Prefixes.Add("http://localhost:$Port/")
try { $listener.Start() } catch { Write-Host "Port $Port is in use. Try another one: serve.ps1 -Port 8200"; exit 1 }
Write-Host "Mortskin: http://localhost:$Port/  (close this window to stop)"
if (-not $NoOpen) { Start-Process "http://localhost:$Port/" }
while ($listener.IsListening) {
    $context = $listener.GetContext()
    $response = $context.Response
    try {
        $name = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath).TrimStart('/')
        if ($name -eq '') { $name = 'index.html' }
        $path = [IO.Path]::GetFullPath((Join-Path $root $name))
        $inside = $path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)
        if ($context.Request.HttpMethod -eq 'GET' -and $inside -and [IO.File]::Exists($path)) {
            $data = [IO.File]::ReadAllBytes($path)
            $type = $types[[IO.Path]::GetExtension($path)]
            $response.ContentType = if ($type) { $type } else { 'application/octet-stream' }
            $response.Headers['Cache-Control'] = 'no-cache'
            $response.ContentLength64 = $data.Length
            $response.OutputStream.Write($data, 0, $data.Length)
        } else { $response.StatusCode = 404 }
    } catch { Write-Host $_.Exception.Message } finally { try { $response.Close() } catch {} }
}
