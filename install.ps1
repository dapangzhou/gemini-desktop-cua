<#
.SYNOPSIS
    Install or uninstall gemini-desktop-cua & gemini-desktop-offload skills/plugin on Windows.
.DESCRIPTION
    Supports installing into:
      - skills (default): %USERPROFILE%\.gemini\config\skills\ + optional model_decision rule in %USERPROFILE%\.gemini\config\rules\
      - plugin:           %USERPROFILE%\.gemini\config\plugins\gemini-desktop-cua\ + optional model_decision rule
      - claude:           %USERPROFILE%\.claude\skills\ (skills only)
.EXAMPLE
    powershell -NoProfile -File .\install.ps1
    powershell -NoProfile -File .\install.ps1 -Mode plugin
    powershell -NoProfile -File .\install.ps1 -Mode skills -SkipRule
    powershell -NoProfile -File .\install.ps1 -Uninstall
#>
[CmdletBinding()]
param(
    [ValidateSet("skills", "plugin", "claude")]
    [string]$Mode = "skills",

    [switch]$SkipRule,

    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$GeminiConfig = Join-Path $env:USERPROFILE ".gemini\config"
$SkillsDest = if ($Mode -eq "claude") {
    Join-Path $env:USERPROFILE ".claude\skills"
} else {
    Join-Path $GeminiConfig "skills"
}
$PluginDest = Join-Path $GeminiConfig "plugins\gemini-desktop-cua"
$RuleDest = Join-Path $GeminiConfig "rules\gemini-desktop-offload.md"

if ($Uninstall) {
    if ($Mode -eq "plugin") {
        if (Test-Path $PluginDest) {
            Remove-Item -Recurse -Force $PluginDest
            Write-Host "[Removed] $PluginDest"
        }
    } else {
        foreach ($name in @("gemini-desktop-cua", "gemini-desktop-offload")) {
            $p = Join-Path $SkillsDest $name
            if (Test-Path $p) {
                Remove-Item -Recurse -Force $p
                Write-Host "[Removed] $p"
            }
        }
    }
    if (-not $SkipRule -and $Mode -ne "claude" -and (Test-Path $RuleDest)) {
        Remove-Item -Force $RuleDest
        Write-Host "[Removed] $RuleDest"
    }
    Write-Host "Uninstall complete."
    exit 0
}

if ($Mode -eq "plugin") {
    New-Item -ItemType Directory -Force -Path $PluginDest | Out-Null
    Copy-Item -Force (Join-Path $RepoRoot "plugin.json") (Join-Path $PluginDest "plugin.json")
    Copy-Item -Force (Join-Path $RepoRoot "README.md") (Join-Path $PluginDest "README.md")
    Copy-Item -Recurse -Force (Join-Path $RepoRoot "skills") (Join-Path $PluginDest "skills")
    Write-Host "[Installed Plugin] $PluginDest"
} else {
    New-Item -ItemType Directory -Force -Path $SkillsDest | Out-Null
    foreach ($name in @("gemini-desktop-cua", "gemini-desktop-offload")) {
        $src = Join-Path $RepoRoot "skills\$name"
        $dst = Join-Path $SkillsDest $name
        if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
        Copy-Item -Recurse -Force $src $dst
        Write-Host "[Installed Skill] $dst"
    }
}

if (-not $SkipRule -and $Mode -ne "claude") {
    $ruleDir = Split-Path -Parent $RuleDest
    New-Item -ItemType Directory -Force -Path $ruleDir | Out-Null
    Copy-Item -Force (Join-Path $RepoRoot "rules\gemini-desktop-offload.md") $RuleDest
    Write-Host "[Installed Rule (model_decision)] $RuleDest"
}

Write-Host ""
Write-Host "Installation complete! Quick health check:"
if ($Mode -eq "plugin") {
    Write-Host "  node `"$PluginDest\skills\gemini-desktop-cua\scripts\gemini_cua.mjs`" check --allow-foreground --json"
} else {
    Write-Host "  node `"$SkillsDest\gemini-desktop-cua\scripts\gemini_cua.mjs`" check --allow-foreground --json"
}
