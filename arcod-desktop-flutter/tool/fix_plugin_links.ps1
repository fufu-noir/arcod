# Replace Flutter's plugin symlinks with real directory copies (see windows_build.cmd).
$dir = Join-Path (Split-Path $PSScriptRoot -Parent) 'windows\flutter\ephemeral\.plugin_symlinks'
foreach ($item in Get-ChildItem -LiteralPath $dir -Force) {
    $target = $item.Target
    if ($item.LinkType -and $target) {
        $t = ($target | Select-Object -First 1) -replace '^\\\\\?\\', ''
        cmd /c rmdir "$($item.FullName)" | Out-Null
        Copy-Item -LiteralPath $t -Destination $item.FullName -Recurse -Force
        Write-Output "copied $($item.Name)"
    }
}
