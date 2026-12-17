<p align="center">
  <img src="assets/logo-animated.svg" width="132" height="132" alt="Логотип TokenRouter Studio">
</p>

<h1 align="center">TokenRouter Studio</h1>

<p align="center">Модели TokenRouter в Claude Code — за три шага, с проверкой ключа, каталогом моделей и локальным LiteLLM-прокси.</p>

<p align="center">
  <a href="https://github.com/DaHoH666/tokenrouter-studio/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/DaHoH666/tokenrouter-studio/ci.yml?branch=main&style=flat-square&label=CI&logo=githubactions&logoColor=white" alt="CI"></a>
  <a href="https://github.com/DaHoH666/tokenrouter-studio/actions/workflows/codeql.yml"><img src="https://img.shields.io/github/actions/workflow/status/DaHoH666/tokenrouter-studio/codeql.yml?branch=main&style=flat-square&label=CodeQL&logo=github&logoColor=white" alt="CodeQL"></a>
  <a href="https://github.com/DaHoH666/tokenrouter-studio/releases/latest"><img src="https://img.shields.io/github/v/release/DaHoH666/tokenrouter-studio?style=flat-square&label=release&color=6d8bff" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/DaHoH666/tokenrouter-studio?style=flat-square&label=license&color=4ade9c" alt="Лицензия MIT"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D6?style=flat-square&logo=windows11&logoColor=white" alt="Windows 10/11 x64">
  <img src="https://img.shields.io/badge/node-22%20%7C%2024-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22 | 24">
</p>

<p align="center">
  <a href="https://dahoh666.github.io/tokenrouter-studio/"><img src="https://img.shields.io/badge/%D1%81%D0%B0%D0%B9%D1%82-%D0%BF%D1%80%D0%BE%D0%B5%D0%BA%D1%82%D0%B0-6d8bff?style=for-the-badge&logo=googlechrome&logoColor=white" alt="Сайт проекта"></a>
  <a href="https://github.com/DaHoH666/tokenrouter-studio/releases/download/v1.1.0/TokenRouter-Studio-1.1.0-win-x64.exe"><img src="https://img.shields.io/badge/%D1%81%D0%BA%D0%B0%D1%87%D0%B0%D1%82%D1%8C-EXE%20%D0%B4%D0%BB%D1%8F%20Windows-6d8bff?style=for-the-badge&logo=windows11&logoColor=white" alt="Скачать EXE для Windows"></a>
</p>

<p align="center">
  <a href="https://dahoh666.github.io/tokenrouter-studio/">
    <img src="docs/screenshots/tr-01-key.png" width="880" alt="TokenRouter Studio: первый экран с полем API-ключа и переключателем новогоднего оформления">
  </a>
</p>

<p align="center">
  <img src="docs/assets/flow-tr.svg" width="960" alt="Как работает TokenRouter Studio: ключ TokenRouter, каталог моделей, профиль и прокси, Claude Code">
</p>

Десктопное приложение для Windows (один portable EXE), которое устанавливает модели TokenRouter (включая `deepseek/deepseek-v4.1-flash-1214-free`) в Claude Code: проверяет API-ключ, показывает каталог моделей TokenRouter и создаёт готовый профиль с лаунчерами.

- **Платформа:** Windows 10/11 x64 (основная); генераторы профиля и клиент API не зависят от Electron и тестируются на Node.js
- **Стек:** Electron 45, ванильный JavaScript без бандлера, встроенные модули Node.js, `node --test`
- **Лицензия:** [MIT](LICENSE)
- **Сайт проекта:** [dahoh666.github.io/tokenrouter-studio](https://dahoh666.github.io/tokenrouter-studio/) — интерактивная схема, галерея экранов и загрузка

> Проект не связан с TokenRouter, Anthropic и DeepSeek. Claude и Claude Code — продукты Anthropic; названия моделей и сервисов принадлежат их владельцам.

## Скачать

| Платформа | Файл | Размер | SHA-256 |
| --- | --- | --- | --- |
| Windows 10/11 x64 | [`TokenRouter-Studio-1.1.0-win-x64.exe`](https://github.com/DaHoH666/tokenrouter-studio/releases/download/v1.1.0/TokenRouter-Studio-1.1.0-win-x64.exe) | ≈ 106 МБ | `7F93C2318C5D84A84C090456922C9B4178FED06EE4094F61B0E1B9542F066683` |

Проверить файл после скачивания:

```powershell
Get-FileHash .\TokenRouter-Studio-1.1.0-win-x64.exe -Algorithm SHA256
```

## Скриншоты

| Ключ и проверка доступа | Каталог моделей TokenRouter |
| --- | --- |
| ![Первый экран: поле API-ключа и переключатель новогоднего оформления](docs/screenshots/tr-01-key.png) | ![Каталог моделей с поиском, фильтрами и счётчиками «Бесплатные» и «Рекомендованные»](docs/screenshots/tr-02-models.png) |
| **Установка профиля** | **Готовый профиль** |
| ![Выбор модели, режима подключения, папки профиля и установка компонентов](docs/screenshots/tr-03-install.png) | ![Экран готовности с моделью deepseek/deepseek-v4.1-flash-1214-free и локальным адресом LiteLLM-прокси](docs/screenshots/tr-04-done.png) |

## Возможности

- **Проверка ключа и каталог моделей.** Ключ проверяется запросом к `https://api.tokenrouter.com/v1/models`, после чего сразу загружается каталог доступных моделей.
- **Поиск и фильтры.** Поиск по каталогу, фильтры «бесплатные» и «рекомендованные», провайдер и поддерживаемые эндпоинты у каждой модели.
- **Самодостаточная папка профиля** `%USERPROFILE%\.tokenrouter\profiles\<модель>`:
  - `settings.<slug>.json` — настройки Claude Code для выбранной модели;
  - `launch-<slug>.cmd` и `launch-<slug>.sh` — лаунчеры;
  - `README.txt` — краткая памятка по запуску.
- **Режим LiteLLM-прокси** (выбран по умолчанию и рекомендуется для DeepSeek): создаёт `config.yaml`, `env`, `proxy.cmd`, `proxy.sh` и `cache_optimizer.py` — локальный прокси на `127.0.0.1` (у каждого профиля свой постоянный порт из диапазона 4100–4899, поэтому профили не конфликтуют между собой). Прокси ходит в TokenRouter через `/v1/chat/completions`, поэтому работают видимое мышление (reasoning) и изображения; локальный мастер-ключ детерминированно выводится из ключа TokenRouter и модели, так что переустановка профиля не ломает уже запущенный прокси.
- **Режим «напрямую через TokenRouter»** (упрощённый): Claude Code обращается к Anthropic-совместимому `/v1/messages` с заголовком `x-api-key` (`ANTHROPIC_API_KEY`). Без мышления и изображений; для части бесплатных моделей может не подходить.
- **Bypass permissions** (включён по умолчанию, можно снять галочку): добавляет в профиль `permissions.defaultMode: "bypassPermissions"`. См. предупреждение ниже.
- **Ярлык на рабочем столе** и запуск лаунчера Claude Code из приложения.
- **Автоустановка компонентов:** если Claude Code, uv или LiteLLM не найдены, приложение само скачивает и ставит их (Claude Code — официальный `install.ps1`, uv — официальный `install.ps1`, LiteLLM — `uv tool install --force --python 3.13 --with "a2a-sdk>=1.1.0,<2.0" "litellm[proxy]"`). Перед тем как считать LiteLLM установленным, приложение проверяет целостность его окружения (`pyvenv.cfg`, `Scripts\python.exe`, базовый Python из `pyvenv.cfg`, пакеты `litellm` и `a2a` в `Lib\site-packages`): оставшийся после неполного удаления или прерванной установки `litellm.exe` без рабочего окружения автоматически переустанавливается. Ход установки показывается на экране; если что-то не удалось (например, нет интернета), на экране готовности появляется предупреждение с кнопкой «Повторить установку компонентов».
- **Опциональное запоминание ключа** в зашифрованном виде средствами ОС (Electron `safeStorage`, файл `credentials.bin`). По умолчанию ключ хранится только в памяти до закрытия окна.
- **Новогоднее оформление** со снежинками (золотая палитра, canvas-снегопад), переключатель на первом экране; при системной настройке «Уменьшение движения» снегопад рисуется статичным кадром. Приветствие на плашке зависит от системной даты: в декабре — «С наступающим Новым годом!», в январе — «С наступившим Новым годом!», в остальные месяцы плашка не показывается.
- **Дизайн Liquid Glass** и поддержка `prefers-reduced-motion` на всех экранах.
- **Полное удаление** профилей, компонентов, ярлыков, сохранённого ключа и данных приложения — кнопка «Удалить программу и данные» на первом экране (подробнее ниже).
- **Навигация:** на каждом экране есть кнопки «Вернуться назад» и «Вернуться на главную» (на первом экране неактивны; во время установки, удаления или повторной установки компонентов блокируются).

## Установка и запуск из исходников

Нужны Node.js 20+ и npm (CI проверяет Node 22 и 24).

```powershell
npm install
npm start
```

Если бинарник Electron не скачался при установке (например, из-за отключённых install-скриптов):

```powershell
node node_modules\electron\install.js
```

## Сборка одного EXE

```powershell
$env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'
npm run dist
```

Готовый файл: `dist\TokenRouter-Studio-1.1.0-win-x64.exe` — единственный артефакт: портативный однофайловый EXE для Windows x64 (NSIS-установщик не собирается). При первом запуске EXE распаковывает приложение во временную папку и запускает его. Сборка не подписана сертификатом кода (`signExecutable: false`), поэтому SmartScreen при первом запуске может показать предупреждение «Неизвестный издатель». В свойствах EXE указан автор/издатель `DaHoH666`.

Перерисовать иконки из `assets/logo.svg`:

```powershell
npm run icon
```

Скрипт (`electron scripts/render-icons.js`) обновляет `src/renderer/assets/logo.svg` и `src/renderer/assets/icon.png`, копирует анимированный `src/renderer/assets/logo-animated.svg`, а также пишет `build/icon.png`, `build/icon.ico` (16–256 px) и `assets/logo-512.png`.

## Тесты

```powershell
npm test
```

90 модульных тестов (`node --test`):

- `api.test.js` — клиент TokenRouter: заголовки, `redirect: 'error'`, `credentials: 'omit'`, лимит размера ответа (включая потоковое тело и таймаут, покрывающий чтение тела), коды ошибок, отсутствие утечки ключа в ошибках;
- `installer.test.js` — генератор профиля (включая `permissions.defaultMode: bypassPermissions` только при явном включении), запись файлов, права доступа, защита от выхода за пределы папки;
- `uninstaller.test.js` — реестр установок, разбор ярлыков, сборка плана удаления, защита опасных путей, скрипт отложенной очистки, запуск PowerShell из `.ps1`-файла с самоудалением, эксклюзивная запись вспомогательного файла с правами `0600`;
- `deps.test.js` — автоустановка компонентов: статусы `present/installed/failed/skipped`, коды ошибок, прогресс;
- `greeting.test.js` — приветствие новогоднего режима по дате;
- `liquid-glass.test.js` — эффект Liquid Glass и `prefers-reduced-motion`;
- `branding.test.js` — логотип, PNG/ICO, иконка окна и сборки.

CI (`.github/workflows/ci.yml`) запускает тесты на Windows с Node 22 и 24; CodeQL (`.github/workflows/codeql.yml`) проверяет JavaScript/TypeScript расширенным набором правил; Dependabot (`.github/dependabot.yml`) раз в неделю проверяет обновления npm-зависимостей и GitHub Actions.

## Как пользоваться

1. Вставьте API-ключ TokenRouter (раздел API Keys в кабинете `tokenrouter.com`) и нажмите «Проверить ключ».
2. Выберите модель в каталоге.
3. Выберите режим (по умолчанию — LiteLLM-прокси; прямое подключение — упрощённый вариант), при необходимости измените папку, снимите/оставьте галочки ярлыка и **Bypass permissions**, нажмите «Установить профиль».
4. На экране готовности нажмите «Запустить Claude Code» или «Открыть папку профиля».

### Если LiteLLM установлен неполностью

Если лаунчер сообщает, что окружение LiteLLM повреждено (`failed to locate pyvenv.cfg` или `TypeError: NoneType takes no arguments` из-за отсутствующего `a2a-sdk`), откройте TokenRouter Studio и нажмите «Повторить установку компонентов» на экране готовности либо переустановите профиль: приложение проверит окружение и автоматически переустановит LiteLLM. Перед переустановкой приложение останавливает запущенные процессы LiteLLM из `%APPDATA%\uv\tools\litellm` (посторонние процессы `litellm.exe` вне этого окружения не затрагиваются). Лаунчеры ищут `litellm.exe` в `LITELLM_CMD` из `env`, затем в `%USERPROFILE%\.local\bin`, затем через `where litellm.exe` в `PATH`; лаунчер сам определяет обе ошибки по `proxy.log` и подсказывает действие. Сообщения `Packaged UI ... is invalid or incomplete` в логе не мешают запуску прокси.

## Bypass permissions — важно

Галочка «Bypass permissions — без подтверждений» включена по умолчанию. Она записывает в `settings.<slug>.json`:

```json
"permissions": { "defaultMode": "bypassPermissions" }
```

В этом режиме Claude Code выполняет команды и изменяет файлы **без запросов подтверждения**. Включайте его только для доверенных задач и проектов; если сомневаетесь — снимите галочку перед установкой. При снятой галочке ключ `permissions` в профиль не добавляется, и Claude Code сохраняет стандартные ограничения.

## Полное удаление программы и данных

Кнопка **«Удалить программу и данные»** внизу первого экрана открывает окно подтверждения со списком того, что будет удалено:

- профили Claude Code, созданные приложением (папка `%USERPROFILE%\.tokenrouter` и все пользовательские папки профилей, включая созданные прошлыми версиями);
- ярлыки на рабочем столе, созданные приложением (определяются по метке `(TokenRouter Studio)` в описании ярлыка);
- сохранённый API-ключ (`credentials.bin`), настройки и кэш приложения (`%APPDATA%\TokenRouter Studio`);
- сам portable EXE `TokenRouter Studio` и его временная распакованная копия;
- **Claude Code**, установленный приложением: `~/.local/bin/claude.exe`, `~/.claude`, `~/.claude.json`, `~/.local/share/claude`, `~/.local/state/claude`, `~/.cache/claude`, `%LOCALAPPDATA%\claude-cli-nodejs`;
- **LiteLLM и uv** (если приложение ставило их само): `~/.local/bin/litellm.exe`, `litellm-proxy.exe`, `lite.exe`, `~/.local/state/litellm-ds-cache`, `%APPDATA%\uv` (целиком, если кроме нашего инструментария там ничего нет; иначе только `%APPDATA%\uv\tools\litellm` и `%APPDATA%\uv\python\cpython-3.13*`), `%LOCALAPPDATA%\uv\cache`.

После подтверждения приложение сразу удаляет профили, компоненты (Claude Code, LiteLLM, uv), ярлыки, очищает сохранённый ключ и хранилище сессии; из пользовательского `PATH` убирается запись `.local\bin` (реестр переписывается только если такая запись реально есть). Затем скрытый скрипт PowerShell (запускается из временного `.ps1`-файла и удаляет его за собой) дожидается выхода приложения и процессов Claude Code/LiteLLM из удаляемых путей (останавливает их), после чего с повторами удаляет `%APPDATA%\TokenRouter Studio`, сам EXE, пустые родительские папки (`~/.local`, `~/.tokenrouter` и т.п., если они опустели) и временные файлы. Приложение закрывается автоматически; временная распакованная папка удаляется самим распаковщиком portable-EXE.

**Что не удаляется:** чужие программы и файлы, не установленные приложением, — например, посторонние инструменты в `~/.local/bin` или `%APPDATA%\uv` (если там есть что-то кроме нашего LiteLLM, эти папки не трогаются целиком), а также личные файлы пользователя вне перечисленных путей.

## Безопасность

Меры защиты, модель угроз и результаты аудита описаны в [SECURITY.md](SECURITY.md). Кратко:

- API-ключ отправляется только на `https://api.tokenrouter.com` в заголовке `Authorization`; он не пишется в логи, не попадает в текст ошибок и не копируется из старых профилей.
- Запрос к API идёт с `redirect: 'error'` и `credentials: 'omit'`; размер ответа ограничен 5 МБ (проверяется и для потокового тела), таймаут покрывает чтение тела.
- Рендерер изолирован: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, `app.enableSandbox()`, строгий CSP (`default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'`), запрет навигации, редиректов, новых окон и `webview`, запрет запросов разрешений.
- Каждый IPC-канал доступен только главному фрейму окна приложения с точным локальным `index.html` (проверка `senderFrame` и канонического пути); остальные вызовы отклоняются с кодом `NOT_ALLOWED`.
- В рендерере нет `innerHTML`: разметка строится только через `createElement` и `textContent`.
- IPC-обработчики проверяют входные данные: формат ключа, id модели, режим, имя файла; запись разрешена только внутрь выбранной папки профилей.
- Внешние ссылки открываются только на `https://tokenrouter.com` и `https://www.tokenrouter.com` через системный браузер.
- Запуск Claude Code выполняется через `shell.openPath` для существующего файла лаунчера внутри папки профиля — без запуска `cmd.exe` с пользовательскими аргументами.
- Полное удаление требует явного подтверждения (`confirm: true`), список строится в главном процессе, опасные пути (корень диска, домашняя папка, `~/.claude`, `~/.local`, родитель userData) в него не попадают, `%APPDATA%\TokenRouter Studio` и EXE удаляются только в собранной версии; вспомогательный `.ps1`-файл создаётся эксклюзивно (`flag: 'wx'`) с правами `0600`.
- Ключ в `settings.*.json` / `env` профиля хранится в открытом виде — так его читает Claude Code. Не передавайте папку профиля третьим лицам.

Об уязвимостях сообщайте приватно через GitHub Security Advisories, не через публичные issue.

## Отличия от ручной настройки

- Вместо `.bat`-скриптов и ручного редактирования — приложение с мастером из трёх шагов и одним portable EXE.
- Проверка ключа идёт через `GET /v1/models` (запросы к `/v1/chat/completions` и `/v1/messages` не подходят для проверки), поэтому ключ считается рабочим, если TokenRouter отдаёт по нему каталог моделей.
- Клиент представляется заголовком `User-Agent: TokenRouterStudio/1.0` и не отправляет `Origin` — без User-Agent API отвечает 403.
- Профиль по умолчанию включает `bypassPermissions` (отключается галочкой).
- Реальные ключи в исходники и сборку не включены; в тестах используются только фиктивные значения.

## Структура проекта

```
assets/            SVG-мастер логотипа, анимированный логотип и PNG 512 px
build/             иконки приложения (ICO/PNG) для интерфейса и electron-builder
docs/              сайт проекта для GitHub Pages: index.html, styles.css, main.js, 404.html
  assets/          логотипы, шрифты, OG-обложка и анимированная схема работы
  screenshots/     скриншоты интерфейса для сайта и README
resources/         cache_optimizer.py для proxy-режима
scripts/           render-icons.js — растеризация логотипа в PNG/ICO
src/main/          главный процесс Electron
  main.js          окно, CSP, IPC, проверки доступа
  preload.js       мост contextBridge (window.studio)
  tokenrouter.js   клиент API TokenRouter
  installer.js     генерация профиля и запись файлов
  keyStore.js      шифрованное хранение ключа (safeStorage)
  uninstaller.js   реестр установок, план полного удаления, отложенная очистка
  deps.js          автоустановка Claude Code, uv и LiteLLM
src/renderer/      интерфейс: index.html, styles.css, app.js
  greeting.js      приветствие новогоднего режима по дате
  liquid-glass.js  эффект Liquid Glass
  assets/          логотип, анимированный логотип и иконка для интерфейса
test/              модульные тесты (node --test)
.github/           CI, CodeQL, Dependabot и шаблоны issue/PR
```

`tokenrouter.js`, `installer.js`, `uninstaller.js`, `deps.js`, `greeting.js` и `keyStore.js` не импортируют `electron` и тестируются обычным Node.js.

## Участие в разработке

См. [CONTRIBUTING.md](CONTRIBUTING.md). История изменений — в [CHANGELOG.md](CHANGELOG.md).

## Лицензия

[MIT](LICENSE) © 2026 DaHoH666
