'use strict';

/**
 * Profile generator and file writer.
 *
 * Builds a self-contained Claude Code profile folder for the model chosen in
 * TokenRouter Studio. All content is generated deterministically from validated
 * inputs (model id, API key, mode) — nothing is executed from the catalog.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isValidKeyShape, isValidModelId } = require('./tokenrouter');
const { isVerifiedProfileDir } = require('./uninstaller');
const {
  PROFILE_MANIFEST_NAME,
  PROFILE_FORMAT_VERSION,
  PROFILE_TEMPLATE_VERSION,
  buildProfileManifest,
} = require('./profileManifest');

const MASTER_KEY_PATTERN = /^sk-[a-f0-9]{24,128}$/;
const MODES = ['direct', 'proxy'];
// Each profile gets its own deterministic port, so profiles never share a
// proxy (and never collide with older tools listening on the default 4001).
const PROXY_PORT_MIN = 4100;
const PROXY_PORT_MAX = 4899;

const VENDOR_NAMES = {
  deepseek: 'DeepSeek',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  google: 'Google',
  qwen: 'Qwen',
  meta: 'Meta',
  mistral: 'Mistral',
  xai: 'xAI',
  moonshot: 'Moonshot',
  zhipu: 'Zhipu',
};

function friendlyName(modelId) {
  const tail = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId;
  const parts = tail.split(/[-_]+/).filter(Boolean);
  let free = false;
  const words = [];
  for (const part of parts) {
    if (part.toLowerCase() === 'free') {
      free = true;
      continue;
    }
    const lower = part.toLowerCase();
    if (VENDOR_NAMES[lower]) {
      words.push(VENDOR_NAMES[lower]);
    } else if (/^v\d/i.test(part)) {
      words.push(`V${part.slice(1)}`);
    } else if (/^\d/.test(part)) {
      words.push(part);
    } else if (/^[a-z]/i.test(part)) {
      words.push(part[0].toUpperCase() + part.slice(1));
    } else {
      words.push(part);
    }
  }
  return `${words.join(' ') || modelId}${free ? ' (free)' : ''}`;
}

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

function sanitizeSlug(modelId) {
  const slug = String(modelId || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug || 'model';
}

/**
 * Hash-qualified folder name for models whose readable slug collides with a
 * different model (the readable slug is lossy: "a/b-c" and "a-b/c" both become
 * "a-b-c"). Derived from the full model id, so it is stable across installs.
 */
function slugWithHash(modelId) {
  const raw = String(modelId || '');
  const base = sanitizeSlug(raw).slice(0, 32).replace(/-+$/g, '') || 'model';
  const hash = crypto.createHash('sha256').update(`tokenrouter-studio-slug:${raw}`).digest('hex').slice(0, 8);
  return `${base}-${hash}`;
}

/**
 * Picks the profile folder name for modelId inside rootDir. The readable slug
 * is reused when the folder is free or already holds a verified profile of the
 * same model (reinstall / rebuild). When it holds a different model, a
 * deterministic hash-qualified slug is used instead so two models with
 * colliding slugs can both be installed. Returns '' when no safe name is free.
 */
function resolveProfileSlug(rootDir, modelId, options = {}) {
  const {
    existsSync = (p) => fs.existsSync(p),
    lstatSync = (p) => fs.lstatSync(p),
    verify = (dir) => isVerifiedProfileDir(dir, { expectedModelId: modelId }),
  } = options;
  if (typeof rootDir !== 'string' || !rootDir || !isValidModelId(modelId)) return '';
  const candidates = [sanitizeSlug(modelId), slugWithHash(modelId)];
  for (const candidate of candidates) {
    if (!SLUG_PATTERN.test(candidate)) continue;
    const dir = path.join(rootDir, candidate);
    let exists = false;
    try {
      exists = Boolean(existsSync(dir));
    } catch {
      exists = true;
    }
    if (!exists) return candidate;
    let stat = null;
    try {
      stat = lstatSync(dir);
    } catch {
      stat = null;
    }
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue;
    let verified = false;
    try {
      verified = Boolean(verify(dir));
    } catch {
      verified = false;
    }
    if (verified) return candidate;
  }
  return '';
}

function stripControlChars(text) {
  return String(text).replace(/[\r\n\t]+/g, ' ').trim();
}

function proxyPortFor(modelId) {
  // Derived from the full model id, not the lossy slug: two different models
  // whose slugs collide must never share a port.
  const digest = crypto.createHash('sha256').update(`tokenrouter-studio-port:${String(modelId)}`).digest();
  const span = PROXY_PORT_MAX - PROXY_PORT_MIN + 1;
  return PROXY_PORT_MIN + (digest.readUInt32BE(0) % span);
}

function normalizePort(port, fallbackSeed) {
  if (Number.isInteger(port) && port >= 1024 && port <= 65535) return port;
  return proxyPortFor(fallbackSeed || 'model');
}

function normalizeExplicitPort(port) {
  if (!Number.isInteger(port) || port < PROXY_PORT_MIN || port > PROXY_PORT_MAX) {
    throw new Error('INVALID_PORT');
  }
  return port;
}

// The local proxy master key is derived from the TokenRouter key and the
// model, so reinstalling the same profile keeps the same key (a running proxy
// from the previous install keeps accepting Claude Code) without storing
// anything reversible. The TokenRouter key itself never leaves the profile.
function deriveMasterKey(apiKey, modelId) {
  const digest = crypto
    .createHmac('sha256', String(apiKey))
    .update(`tokenrouter-studio-master-key:${String(modelId)}`)
    .digest('hex');
  return `sk-${digest.slice(0, 48)}`;
}

function sanitizeForBat(text) {
  return stripControlChars(text).replace(/["%!^&|<>]/g, '');
}

function sanitizeForShellComment(text) {
  return stripControlChars(text).replace(/[`$"\\]/g, '');
}

function buildSettings({ modelId, apiKey, mode, bypassPermissions, port }) {
  const displayName = friendlyName(modelId);
  const direct = mode === 'direct';
  // The proxy port is the single value resolved for this profile (explicitly
  // allocated when a deterministic port is taken); config.yaml, proxy.cmd,
  // the launchers and the settings URL must all agree on it.
  const proxyPort = direct ? 0 : normalizePort(port, modelId);
  const env = {
    ANTHROPIC_BASE_URL: direct ? 'https://api.tokenrouter.com' : `http://127.0.0.1:${proxyPort}`,
    ANTHROPIC_MODEL: modelId,
    ANTHROPIC_SMALL_FAST_MODEL: modelId,
    ANTHROPIC_DEFAULT_SONNET_MODEL: modelId,
    ANTHROPIC_DEFAULT_OPUS_MODEL: modelId,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: modelId,
    ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: displayName,
    ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: displayName,
    ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: displayName,
    ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION: `${displayName} via TokenRouter`,
    CLAUDE_CODE_SUBAGENT_MODEL: modelId,
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '65536',
    MAX_THINKING_TOKENS: '30000',
    CLAUDE_CODE_MAX_CONTEXT_TOKENS: '300000',
    CLAUDE_CODE_AUTO_COMPACT_WINDOW: '270000',
  };
  // ANTHROPIC_API_KEY (x-api-key) is accepted by TokenRouter directly and is
  // the local LiteLLM master key in proxy mode. ANTHROPIC_AUTH_TOKEN (Bearer)
  // is avoided: TokenRouter's Anthropic endpoint rejected it.
  env.ANTHROPIC_API_KEY = apiKey;

  const settings = {
    $schema: 'https://json.schemastore.org/claude-code-settings.json',
    env,
    model: modelId,
    effortLevel: 'max',
  };
  if (bypassPermissions === true) {
    settings.permissions = { defaultMode: 'bypassPermissions' };
  }
  return `${JSON.stringify(settings, null, 2)}\n`;
}

function profileIdFor(modelId, slug) {
  return 'trp_' + crypto.createHash('sha256').update(`${modelId}\n${slug}`, 'utf8').digest('hex').slice(0, 24);
}

function buildEnvFile({ apiKey, masterKey, profileId }) {
  const id = typeof profileId === 'string' && /^trp_[a-f0-9]{24}$/.test(profileId) ? profileId : '';
  return [
    '# TokenRouter Studio — ключи локального профиля.',
    '# Не передавайте эту папку третьим лицам и не выкладывайте её в git.',
    '# Ключ TokenRouter (api.tokenrouter.com -> API Keys)',
    `TOKENROUTER_API_KEY=${apiKey}`,
    '# Локальный мастер-ключ прокси (сгенерирован автоматически)',
    `LITELLM_MASTER_KEY=${masterKey}`,
    '# Несекретный идентификатор профиля для раздельной статистики кэша',
    `TR_STUDIO_PROFILE_ID=${id || 'legacy'}`,
    '',
  ].join('\n');
}

function buildProxyConfig(modelId, port) {
  const isDeepSeek = modelId.toLowerCase().startsWith('deepseek/');
  const portValue = normalizePort(port, proxyPortFor(modelId));
  const lines = [
    '# TokenRouter Studio — локальный LiteLLM-прокси для Claude Code.',
    `# Claude Code -> 127.0.0.1:${portValue} -> https://api.tokenrouter.com/v1`,
    '# Префикс hosted_vllm/ обязателен: он держит запросы на /v1/chat/completions.',
    'model_list:',
    `  - model_name: ${JSON.stringify(modelId)}`,
    '    litellm_params:',
    `      model: ${JSON.stringify(`hosted_vllm/${modelId}`)}`,
    '      api_base: https://api.tokenrouter.com/v1',
    '      api_key: os.environ/TOKENROUTER_API_KEY',
  ];
  if (isDeepSeek) {
    // Only reasoning_effort: extra_body/chat_template_kwargs makes TokenRouter
    // answer 503 bad_response_status_code after ~70s (verified 2026-12-17).
    lines.push('      reasoning_effort: max');
  }
  lines.push(
    '    model_info:',
    '      supports_reasoning: true',
    `      supports_vision: ${isDeepSeek ? 'true' : 'false'}`,
  );
  if (isDeepSeek) {
    lines.push('      reasoning_effort_levels: ["max"]', '      reasoning_effort_rounding: up');
  }
  lines.push(
    '',
    '# TokenRouter периодически отвечает 502 под нагрузкой: повторяем запрос,',
    '# а не отправляем единственное развёртывание в cooldown.',
    'router_settings:',
    '  disable_cooldowns: true',
    '  num_retries: 3',
    '  retry_after: 1',
    '  allowed_fails: 50',
    '  timeout: 1800',
    '',
    'litellm_settings:',
    '  drop_params: true',
    '  modify_params: true',
    '  callbacks: cache_optimizer.deepseek_cache_optimizer_instance',
    '',
    'general_settings:',
    '  master_key: os.environ/LITELLM_MASTER_KEY',
    '',
  );
  return lines.join('\n');
}

function claudeEnvCleanupCmdLines() {
  return [
    'for /f "delims==" %%v in (\'set ANTHROPIC_ 2^>nul\') do set "%%v="',
    'set "CLAUDE_CODE_SUBAGENT_MODEL="',
    'set "CLAUDE_CODE_MAX_OUTPUT_TOKENS="',
    'set "CLAUDE_CODE_MAX_CONTEXT_TOKENS="',
    'set "CLAUDE_CODE_AUTO_COMPACT_WINDOW="',
    'set "MAX_THINKING_TOKENS="',
  ];
}

function claudeDetectCmdLines() {
  return [
    'set "CLAUDE="',
    'for /f "delims=" %%i in (\'where claude 2^>nul\') do if not defined CLAUDE if exist "%%i" set "CLAUDE=%%i"',
    'if defined CLAUDE goto :run',
    'if exist "%USERPROFILE%\\.local\\bin\\claude.exe" (',
    '  set "CLAUDE=%USERPROFILE%\\.local\\bin\\claude.exe"',
    '  goto :run',
    ')',
    'goto :no_claude',
  ];
}

function claudeRunTailCmdLines(echoLine) {
  return [
    ':run',
    echoLine,
    'echo [*] Profile: "%PROFILE%"',
    'echo.',
    'set "CLAUDE_SHIM="',
    'for %%i in ("%CLAUDE%") do if /i "%%~xi"==".cmd" set "CLAUDE_SHIM=1"',
    'for %%i in ("%CLAUDE%") do if /i "%%~xi"==".bat" set "CLAUDE_SHIM=1"',
    'if defined CLAUDE_SHIM goto :run_shim',
    '"%CLAUDE%" --settings "%PROFILE%" %*',
    'goto :after_run',
    ':run_shim',
    'call "%CLAUDE%" --settings "%PROFILE%" %*',
    ':after_run',
    'set "RC=%ERRORLEVEL%"',
    'if not "%RC%"=="0" (',
    '  echo.',
    '  echo [!] Claude Code exited with code %RC%',
    '  pause',
    ')',
    'exit /b %RC%',
    '',
    ':no_profile',
    'echo [x] Profile not found: "%PROFILE%"',
    'pause',
    'exit /b 1',
    '',
    ':no_claude',
    'echo [x] Claude Code was not found.',
    'echo     Install it: powershell -c "irm https://claude.ai/install.ps1 | iex"',
    'echo     or add its folder to PATH, then run this file again.',
    'pause',
    'exit /b 1',
    '',
  ];
}

function proxyOwnerCheckCmdLines() {
  const script = [
    '$ok = $false;',
    'try {',
    '$c = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort %PORT% -State Listen -ErrorAction Stop | Select-Object -First 1;',
    'if ($c) {',
    '$p = Get-CimInstance Win32_Process -Filter (\'ProcessId=\' + $c.OwningProcess) -ErrorAction Stop;',
    '$names = @(\'python.exe\',\'pythonw.exe\',\'litellm.exe\',\'litellm-proxy.exe\',\'uvicorn.exe\',\'uv.exe\');',
    'if ($p -and $p.Name -and ($names -contains ([string]$p.Name).ToLowerInvariant())) {',
    '$cl = [string]$p.CommandLine;',
    '$cfg = [string]$env:PROXY_CONFIG;',
    'if ($cl -and $cfg -and $cl.IndexOf($cfg, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $cl -match \'(?i)--port\\s+%PORT%(\\s|$)\') { $ok = $true }',
    '}',
    '}',
    '} catch {};',
    'if ($ok) { exit 0 } else { exit 1 }',
  ].join(' ');
  return [
    `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "${script}" >nul 2>&1`,
    'if errorlevel 1 goto :port_conflict',
  ];
}

function buildDirectLaunchCmd({ slug, displayName }) {
  const title = sanitizeForBat(displayName);
  return [
    '@echo off',
    'setlocal EnableExtensions',
    'chcp 65001 >nul',
    `title Claude Code - ${title}`,
    `set "PROFILE=%~dp0settings.${slug}.json"`,
    'if not exist "%PROFILE%" goto :no_profile',
    '',
    'rem Clear inherited variables so they cannot override this profile.',
    ...claudeEnvCleanupCmdLines(),
    '',
    ...claudeDetectCmdLines(),
    '',
    ...claudeRunTailCmdLines(`echo [*] Claude Code - ${title} via TokenRouter`),
  ].join('\r\n');
}

function buildProxyLaunchCmd({ slug, displayName, port }) {
  const title = sanitizeForBat(displayName);
  const proxyPort = normalizePort(port, slug);
  return [
    '@echo off',
    'setlocal EnableExtensions',
    'chcp 65001 >nul',
    `title Claude Code - ${title} (LiteLLM)`,
    `set "PROFILE=%~dp0settings.${slug}.json"`,
    'if not exist "%PROFILE%" goto :no_profile',
    'if not exist "%~dp0env" goto :no_profile',
    `set "PORT=${proxyPort}"`,
    'set "HEALTH=http://127.0.0.1:%PORT%/health/liveliness"',
    'set "MODELS=http://127.0.0.1:%PORT%/v1/models"',
    'set "LOG=%~dp0proxy.log"',
    'set "PROXY_CONFIG=%~dp0config.yaml"',
    'set "MASTERKEY="',
    'for /f "usebackq eol=# tokens=1,* delims==" %%a in ("%~dp0env") do if /i "%%a"=="LITELLM_MASTER_KEY" set "MASTERKEY=%%b"',
    'set "LITELLM_CMD="',
    'for /f "usebackq eol=# tokens=1,* delims==" %%a in ("%~dp0env") do if /i "%%a"=="LITELLM_CMD" set "LITELLM_CMD=%%b"',
    'if defined LITELLM_CMD if not exist "%LITELLM_CMD%" set "LITELLM_CMD="',
    'if not defined LITELLM_CMD if exist "%USERPROFILE%\\.local\\bin\\litellm.exe" set "LITELLM_CMD=%USERPROFILE%\\.local\\bin\\litellm.exe"',
    'if not defined LITELLM_CMD for /f "delims=" %%i in (\'where litellm.exe 2^>nul\') do if not defined LITELLM_CMD set "LITELLM_CMD=%%i"',
    'if not defined LITELLM_CMD set "LITELLM_CMD=%USERPROFILE%\\.local\\bin\\litellm.exe"',
    '',
    'rem Start the local LiteLLM proxy if it is not running yet.',
    'curl.exe -s -f -o NUL --max-time 2 "%HEALTH%" >nul 2>&1',
    'if errorlevel 1 goto :start_proxy',
    'rem Never send the master key to a port that is not owned by this profile proxy.',
    ...proxyOwnerCheckCmdLines(),
    'curl.exe -s -f -o NUL --max-time 3 -H "Authorization: Bearer %MASTERKEY%" "%MODELS%" >nul 2>&1',
    'if not errorlevel 1 goto :proxy_ok',
    ':port_conflict',
    'echo [x] Port %PORT% is already used by another proxy or an old profile.',
    'echo     Close the old LiteLLM / TokenRouter proxy window and run this launcher again.',
    'pause',
    'exit /b 1',
    '',
    ':start_proxy',
    'if not exist "%LITELLM_CMD%" goto :no_litellm',
    'echo [*] Starting the LiteLLM proxy on 127.0.0.1:%PORT% ...',
    'start "tokenrouter-litellm" /min /d "%~dp0" cmd /d /c "proxy.cmd > proxy.log 2>&1"',
    'set /a tries=0',
    ':wait_proxy',
    'ping -n 2 127.0.0.1 >nul 2>&1',
    'curl.exe -s -f -o NUL --max-time 2 "%HEALTH%" >nul 2>&1',
    'if not errorlevel 1 goto :verify_started_owner',
    'findstr /C:"failed to locate pyvenv.cfg" "%LOG%" >nul 2>&1',
    'if not errorlevel 1 goto :litellm_broken',
    'findstr /C:"TypeError: NoneType takes no arguments" "%LOG%" >nul 2>&1',
    'if not errorlevel 1 goto :litellm_incomplete',
    'set /a tries+=1',
    'if %tries% lss 60 goto :wait_proxy',
    'echo [x] The proxy did not start in 60 seconds. Last log lines:',
    'type "%LOG%"',
    'pause',
    'exit /b 1',
    '',
    ':verify_started_owner',
    'rem The proxy just started: confirm the listener on the port really is this',
    'rem profile proxy before sending the master key to it.',
    ...proxyOwnerCheckCmdLines(),
    'curl.exe -s -f -o NUL --max-time 3 -H "Authorization: Bearer %MASTERKEY%" "%MODELS%" >nul 2>&1',
    'if errorlevel 1 goto :port_conflict',
    'goto :proxy_ok',
    '',
    ':litellm_broken',
    'echo [x] LiteLLM is installed incompletely: its Python environment is damaged (pyvenv.cfg is missing).',
    'echo     Open TokenRouter Studio and click "Retry component installation" or reinstall the profile.',
    'echo     Last log lines:',
    'type "%LOG%"',
    'pause',
    'exit /b 1',
    '',
    ':litellm_incomplete',
    'echo [x] LiteLLM is installed incompletely: a required runtime package (a2a-sdk) is missing.',
    'echo     Open TokenRouter Studio and click "Retry component installation" or reinstall the profile.',
    'echo     Last log lines:',
    'type "%LOG%"',
    'pause',
    'exit /b 1',
    '',
    ':no_litellm',
    'echo [x] LiteLLM was not found: "%LITELLM_CMD%"',
    'echo     Open TokenRouter Studio and click "Retry component installation" or reinstall the profile.',
    'pause',
    'exit /b 1',
    '',
    ':proxy_ok',
    'set "MASTERKEY="',
    ...claudeEnvCleanupCmdLines(),
    ...claudeDetectCmdLines(),
    '',
    ...claudeRunTailCmdLines(`echo [*] Claude Code - ${title} via local LiteLLM proxy`),
  ].join('\r\n');
}

function buildProxyCmd(port) {
  const proxyPort = normalizePort(port, 'proxy');
  return [
    '@echo off',
    'REM TokenRouter Studio - local LiteLLM proxy launcher.',
    'REM Keys are read from the env file next to this script.',
    'setlocal',
    'set "CFGDIR=%~dp0"',
    'set "PYTHONPATH=%CFGDIR%"',
    'set "PYTHONUNBUFFERED=1"',
    'set "PYTHONIOENCODING=utf-8"',
    'set "PYTHONUTF8=1"',
    'set "LITELLM_LOG=WARNING"',
    'for /f "usebackq eol=# tokens=1,* delims==" %%a in ("%CFGDIR%env") do set "%%a=%%b"',
    'if defined LITELLM_CMD if not exist "%LITELLM_CMD%" set "LITELLM_CMD="',
    'if not defined LITELLM_CMD if exist "%USERPROFILE%\\.local\\bin\\litellm.exe" set "LITELLM_CMD=%USERPROFILE%\\.local\\bin\\litellm.exe"',
    'if not defined LITELLM_CMD for /f "delims=" %%i in (\'where litellm.exe 2^>nul\') do if not defined LITELLM_CMD set "LITELLM_CMD=%%i"',
    'if not defined LITELLM_CMD set "LITELLM_CMD=%USERPROFILE%\\.local\\bin\\litellm.exe"',
    'if not exist "%LITELLM_CMD%" (',
    '  echo [x] LiteLLM was not found: "%LITELLM_CMD%"',
    '  echo     Open TokenRouter Studio and click "Retry component installation" or reinstall the profile.',
    '  exit /b 1',
    ')',
    `"%LITELLM_CMD%" --config "%CFGDIR%config.yaml" --host 127.0.0.1 --port ${proxyPort} --num_workers 1`,
    '',
  ].join('\r\n');
}

function buildDirectLaunchSh({ slug, displayName }) {
  const title = sanitizeForShellComment(displayName);
  return [
    '#!/usr/bin/env bash',
    `# Claude Code - ${title} via TokenRouter`,
    'set -euo pipefail',
    'DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    `PROFILE="$DIR/settings.${slug}.json"`,
    'if [ ! -f "$PROFILE" ]; then echo "Profile not found: $PROFILE" >&2; exit 1; fi',
    'for var in $(compgen -v | grep -E \'^(ANTHROPIC_|CLAUDE_CODE_|MAX_THINKING_TOKENS)\' || true); do unset "$var"; done',
    'exec claude --settings "$PROFILE" "$@"',
    '',
  ].join('\n');
}

function buildProxyLaunchSh({ slug, displayName, port }) {
  const title = sanitizeForShellComment(displayName);
  const proxyPort = normalizePort(port, slug);
  return [
    '#!/usr/bin/env bash',
    `# Claude Code - ${title} via local LiteLLM proxy`,
    'set -euo pipefail',
    'DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    `PROFILE="$DIR/settings.${slug}.json"`,
    'if [ ! -f "$PROFILE" ]; then echo "Profile not found: $PROFILE" >&2; exit 1; fi',
    `HEALTH="http://127.0.0.1:${proxyPort}/health/liveliness"`,
    `MODELS_URL="http://127.0.0.1:${proxyPort}/v1/models"`,
    'proxy_is_ours() {',
    '  local cfg="$DIR/config.yaml"',
    '  local pid cmd',
    '  command -v lsof >/dev/null 2>&1 || return 1',
    `  local pids="$(lsof -nP -iTCP:${proxyPort} -sTCP:LISTEN -t 2>/dev/null || true)"`,
    '  [ -n "$pids" ] || return 1',
    '  for pid in $pids; do',
    '    cmd="$(ps -o args= -p "$pid" 2>/dev/null || true)"',
    '    case "$cmd" in',
    '      *--config\\ \\"$cfg\\"*) return 0 ;;',
    '      *--config\\ "$cfg"*) return 0 ;;',
    '    esac',
    '  done',
    '  return 1',
    '}',
    'if ! curl -fsS --max-time 2 "$HEALTH" >/dev/null 2>&1; then',
    `  echo "[*] Starting the LiteLLM proxy on 127.0.0.1:${proxyPort} ..."`,
    '  (cd "$DIR" && nohup bash "$DIR/proxy.sh" >> "$DIR/proxy.log" 2>&1 &)',
    '  tries=0',
    '  until curl -fsS --max-time 2 "$HEALTH" >/dev/null 2>&1; do',
    '    tries=$((tries + 1))',
    '    if [ "$tries" -ge 60 ]; then echo "The proxy did not start in 60 seconds. See proxy.log." >&2; exit 1; fi',
    '    sleep 1',
    '  done',
    'fi',
    '# A listener answering on the port must be this profile proxy: verify before',
    '# reading and sending the master key (also after a proxy we just started).',
    'if ! proxy_is_ours; then',
    `  echo "[x] Port ${proxyPort} is already used by another process. Close it and run this launcher again." >&2`,
    '  exit 1',
    'fi',
    'MASTER_KEY="$(sed -n \'s/^LITELLM_MASTER_KEY=//p\' "$DIR/env" | head -n 1 | tr -d \'\\r\')"',
    'if ! curl -fsS --max-time 3 -H "Authorization: Bearer $MASTER_KEY" "$MODELS_URL" >/dev/null 2>&1; then',
    `  echo "[x] Port ${proxyPort} is already used by another proxy or an old profile. Close it and run this launcher again." >&2`,
    '  exit 1',
    'fi',
    'MASTER_KEY=""',
    'for var in $(compgen -v | grep -E \'^(ANTHROPIC_|CLAUDE_CODE_|MAX_THINKING_TOKENS|TOKENROUTER_API_KEY|LITELLM_MASTER_KEY)\' || true); do unset "$var"; done',
    'exec claude --settings "$PROFILE" "$@"',
    '',
  ].join('\n');
}

function buildProxySh(port) {
  const proxyPort = normalizePort(port, 'proxy');
  return [
    '#!/usr/bin/env bash',
    '# TokenRouter Studio — запуск локального LiteLLM-прокси.',
    'set -euo pipefail',
    'DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
    'set -a; . "$DIR/env"; set +a',
    'export PYTHONPATH="$DIR"',
    'exec "${LITELLM_CMD:-litellm}" --config "$DIR/config.yaml" --host 127.0.0.1 --port ' + proxyPort + ' --num_workers 1',
    '',
  ].join('\n');
}

function buildProfileReadme({ modelId, mode, displayName, bypassPermissions, port }) {
  const proxyPort = mode === 'direct' ? null : normalizePort(port, proxyPortFor(modelId));
  const bypassLines =
    bypassPermissions === true
      ? [
          '* Профиль включает обход подтверждений (bypassPermissions):',
          '  Claude Code выполняет команды и правки файлов без запросов подтверждения.',
          '  Используйте профиль только с доверенными задачами и проектами.',
        ]
      : [
          '* Профиль не включает обход подтверждений (bypassPermissions):',
          '  Claude Code сохраняет стандартные ограничения.',
        ];
  const lines = [
    `Claude Code — ${displayName}`,
    '='.repeat(48),
    '',
    `Модель : ${modelId}`,
    `Режим  : ${mode === 'direct' ? 'напрямую через TokenRouter (Anthropic API)' : `через локальный LiteLLM-прокси (127.0.0.1:${proxyPort})`}`,
    '',
    'Запуск',
    '------',
    'Windows : двойной клик по launch-*.cmd',
    'Linux / macOS : bash launch-*.sh',
    '',
    'Можно передавать любые аргументы Claude Code, например:',
    '  launch-*.cmd -p "Reply with exactly OK"',
    '',
    'Проверка',
    '--------',
    'Внутри сессии выполните /status — должны совпасть base URL и model.',
    '',
    'Безопасность',
    '-------------',
    '* В файле settings.*.json (и в env для режима прокси) лежит ваш API-ключ.',
    '  Не передавайте папку третьим лицам и не выкладывайте её в git/облако.',
    ...bypassLines,
    '* Claude Code, запущенный с этим профилем, использует общие настройки,',
    '  MCP-серверы и историю вашей обычной установки Claude Code.',
    '* Профиль создан в TokenRouter Studio (разработчик: DaHoH666).',
    '',
  ];
  return lines.join('\r\n');
}

function validateInputs({ modelId, apiKey, mode, masterKey }) {
  if (!isValidModelId(modelId)) throw new Error('INVALID_MODEL');
  if (!isValidKeyShape(apiKey)) throw new Error('INVALID_KEY');
  if (!MODES.includes(mode)) throw new Error('INVALID_MODE');
  if (mode === 'proxy' && !MASTER_KEY_PATTERN.test(String(masterKey || ''))) {
    throw new Error('INVALID_MASTER_KEY');
  }
}

function createInstallPlan(options) {
  const { modelId, apiKey, mode, masterKey, cacheOptimizerSource, appVersion } = options || {};
  const bypassPermissions = Boolean(options && options.bypassPermissions === true);
  validateInputs({ modelId, apiKey, mode, masterKey });

  const slug =
    typeof options.slug === 'string' && options.slug.length > 0
      ? options.slug
      : sanitizeSlug(modelId);
  if (!SLUG_PATTERN.test(slug)) throw new Error('INVALID_SLUG');
  const displayName = friendlyName(modelId);
  const port =
    mode === 'proxy'
      ? options && options.port !== undefined
        ? normalizeExplicitPort(options.port)
        : proxyPortFor(modelId)
      : undefined;
  const files = [];

  files.push({
    name: `settings.${slug}.json`,
    content: buildSettings({
      modelId,
      apiKey: mode === 'direct' ? apiKey : masterKey,
      mode,
      bypassPermissions,
      port,
    }),
    description: 'Профиль Claude Code: адрес API, модель и ключ доступа',
    sensitive: true,
  });
  files.push({
    name: 'README.txt',
    content: buildProfileReadme({ modelId, mode, displayName, bypassPermissions, port }),
    description: 'Краткая инструкция по запуску',
    sensitive: false,
  });

  if (mode === 'direct') {
    files.push({ name: `launch-${slug}.cmd`, content: buildDirectLaunchCmd({ slug, displayName }), description: 'Лаунчер для Windows', sensitive: false });
    files.push({ name: `launch-${slug}.sh`, content: buildDirectLaunchSh({ slug, displayName }), description: 'Лаунчер для Linux и macOS', sensitive: false });
  } else {
    files.push({ name: 'config.yaml', content: buildProxyConfig(modelId, port), description: 'Конфигурация моделей для LiteLLM', sensitive: false });
    files.push({
      name: 'env',
      content: buildEnvFile({ apiKey, masterKey, profileId: profileIdFor(modelId, slug) }),
      description: 'Ключи TokenRouter и локального прокси',
      sensitive: true,
    });
    files.push({ name: 'proxy.cmd', content: buildProxyCmd(port), description: 'Запуск LiteLLM-прокси для Windows', sensitive: false });
    files.push({ name: 'proxy.sh', content: buildProxySh(port), description: 'Запуск LiteLLM-прокси для Linux и macOS', sensitive: false });
    files.push({ name: `launch-${slug}.cmd`, content: buildProxyLaunchCmd({ slug, displayName, port }), description: 'Лаунчер для Windows (поднимает прокси)', sensitive: false });
    files.push({ name: `launch-${slug}.sh`, content: buildProxyLaunchSh({ slug, displayName, port }), description: 'Лаунчер для Linux и macOS (поднимает прокси)', sensitive: false });
    if (typeof cacheOptimizerSource === 'string' && cacheOptimizerSource.length > 0) {
      files.push({ name: 'cache_optimizer.py', content: cacheOptimizerSource, description: 'Оптимизация префикс-кэша DeepSeek', sensitive: false });
    }
  }

  files.push({
    name: PROFILE_MANIFEST_NAME,
    content: buildProfileManifest(files, { appVersion }),
    description: 'Версия шаблонов и контрольные суммы файлов профиля',
    sensitive: false,
  });
  return {
    slug,
    displayName,
    modelId,
    mode,
    proxyPort: port,
    profileFormatVersion: PROFILE_FORMAT_VERSION,
    templateVersion: PROFILE_TEMPLATE_VERSION,
    files,
  };
}

const GENERATED_PROFILE_FILES = [PROFILE_MANIFEST_NAME, 'README.txt', 'config.yaml', 'env', 'proxy.cmd', 'proxy.sh', 'cache_optimizer.py'];

function writeInstall(profileDir, plan, options = {}) {
  const root = path.resolve(profileDir);
  const resolvedRoot = path.resolve(options.allowedRoot || profileDir);
  if (!(root === resolvedRoot || root.startsWith(resolvedRoot + path.sep))) {
    throw new Error('INVALID_DESTINATION');
  }
  const files = Array.isArray(plan && plan.files) ? plan.files : [];
  const names = new Set();
  for (const file of files) {
    if (
      !file ||
      typeof file.name !== 'string' ||
      !/^[A-Za-z0-9._-]+$/.test(file.name) ||
      file.name.includes('..') ||
      names.has(file.name)
    ) {
      throw new Error('INVALID_FILE_NAME');
    }
    names.add(file.name);
  }
  // Never write into a folder that already holds something else: only a fresh
  // folder, or an existing verified profile for the same model (reinstall /
  // same-folder rebuild), may be written to.
  const rootExisted = fs.existsSync(root);
  if (rootExisted) {
    let stat;
    try {
      stat = fs.lstatSync(root);
    } catch {
      throw new Error('ALREADY_EXISTS');
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('INVALID_DESTINATION');
    let existing = [];
    try {
      existing = fs.readdirSync(root);
    } catch {
      existing = [];
    }
    const expectedModelId = typeof plan.modelId === 'string' ? plan.modelId : '';
    if (existing.length > 0 && !isVerifiedProfileDir(root, { expectedModelId })) {
      throw new Error('ALREADY_EXISTS');
    }
  }

  const parent = path.dirname(root);
  fs.mkdirSync(parent, { recursive: true });
  const tag = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const stageDir = path.join(parent, `.tr-stage-${tag}`);
  const backupDir = path.join(parent, `.tr-backup-${tag}`);
  const placed = [];
  const backupMoved = [];
  let rootCreatedNow = false;
  let backupCreated = false;
  const cleanup = (dir) => {
    try {
      // Retries cover transient Windows locks (antivirus / indexer) so the
      // temporary folders holding profile keys are actually removed.
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return true;
    } catch {
      return false;
    }
  };
  const moveToBackup = (name) => {
    if (!backupCreated) {
      fs.mkdirSync(backupDir, { recursive: false });
      backupCreated = true;
    }
    const from = path.join(root, name);
    const to = path.join(backupDir, name);
    fs.renameSync(from, to);
    backupMoved.push({ from, to });
  };

  try {
    // 1. Stage every file next to the profile folder on the same volume.
    fs.mkdirSync(stageDir, { recursive: false });
    for (const file of files) {
      const staged = path.join(stageDir, file.name);
      fs.writeFileSync(staged, file.content, { encoding: 'utf8' });
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(staged, fileMode(file));
        } catch {
          /* chmod is best-effort */
        }
      }
    }

    // 2. Move stale generated files (old mode / old slug) aside and set up rollback.
    if (!rootExisted) {
      fs.mkdirSync(root, { recursive: false });
      rootCreatedNow = true;
    } else {
      const stale = new Set(GENERATED_PROFILE_FILES);
      for (const name of fs.readdirSync(root)) {
        if (/^settings\.[A-Za-z0-9._-]+\.json$/.test(name) || /^launch-[A-Za-z0-9._-]+\.(cmd|sh)$/.test(name)) {
          stale.add(name);
        }
      }
      for (const name of stale) {
        if (names.has(name)) continue;
        const target = path.join(root, name);
        let st;
        try {
          st = fs.lstatSync(target);
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile()) continue;
        moveToBackup(name);
      }
    }

    // 3. Swap files in. Any existing target is moved to the backup folder first
    //    so the previous profile can be restored if a later step fails.
    for (const file of files) {
      const target = path.join(root, file.name);
      let st = null;
      try {
        st = fs.lstatSync(target);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      if (st) {
        if (st.isSymbolicLink() || !st.isFile()) throw new Error('INVALID_DESTINATION');
        moveToBackup(file.name);
      }
      fs.renameSync(path.join(stageDir, file.name), target);
      placed.push(target);
    }

    // Both temp folders can contain sensitive files (the new profile in the
    // stage folder, the previous profile in the backup folder). Never drop the
    // result of their removal silently: report leftovers so the UI can warn.
    const warnings = [];
    for (const [dir, exists] of [
      [stageDir, true],
      [backupDir, backupCreated],
    ]) {
      if (!exists) continue;
      if (!cleanup(dir) && fs.existsSync(dir)) {
        warnings.push({ code: 'TEMP_CLEANUP_FAILED', path: dir });
      }
    }
    return { dir: root, files: files.map((file) => path.join(root, file.name)), warnings };
  } catch (err) {
    for (const target of placed.reverse()) {
      try {
        fs.rmSync(target, { force: true });
      } catch {
        /* rollback continues */
      }
    }
    if (rootCreatedNow) {
      try {
        fs.rmSync(root, { recursive: true, force: true });
      } catch {
        /* rollback continues */
      }
    }
    for (const item of backupMoved.reverse()) {
      try {
        fs.mkdirSync(path.dirname(item.from), { recursive: true });
        fs.renameSync(item.to, item.from);
      } catch {
        /* rollback continues */
      }
    }
    cleanup(stageDir);
    cleanup(backupDir);
    throw err;
  }
}

/**
 * Planned permissions for a generated profile file on POSIX systems:
 * files holding the API/master key are owner-only, launchers are executable,
 * everything else is readable. Windows ignores these bits (ACL-based).
 */
function fileMode(file) {
  if (!file) return 0o644;
  if (file.sensitive) return 0o600;
  return /\.(sh|cmd)$/.test(file.name) ? 0o700 : 0o644;
}

function buildLaunchCommand(profileDir, slug, mode, platform = process.platform) {
  const launchFile = `launch-${slug}.${platform === 'win32' ? 'cmd' : 'sh'}`;
  return path.join(profileDir, launchFile);
}

module.exports = {
  MODES,
  PROXY_PORT_MIN,
  PROXY_PORT_MAX,
  proxyPortFor,
  deriveMasterKey,
  profileIdFor,
  friendlyName,
  sanitizeSlug,
  slugWithHash,
  resolveProfileSlug,
  buildSettings,
  buildEnvFile,
  buildProxyConfig,
  buildDirectLaunchCmd,
  buildProxyLaunchCmd,
  buildDirectLaunchSh,
  buildProxyLaunchSh,
  buildProfileReadme,
  createInstallPlan,
  writeInstall,
  fileMode,
  buildLaunchCommand,
  validateInputs,
  PROFILE_MANIFEST_NAME,
  PROFILE_FORMAT_VERSION,
  PROFILE_TEMPLATE_VERSION,
};
