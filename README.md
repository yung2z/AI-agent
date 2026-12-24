# AI Deployment Agent

CLI для развёртывания приложений из GitHub или локальной папки. В одном сообщении можно указать проект, способ размещения, бюджет и срок. Агент анализирует исходники, задаёт уточняющие вопросы и предлагает план. После сборки и проверок показывает смету. Облачная публикация требует отдельного подтверждения.

**Стек** · TypeScript и Node.js для CLI · LangGraph для диалога · GigaChat или Cloud.ru Foundation Models для обсуждения плана · Railpack для анализа одиночных приложений · BuildKit и Docker для сборки и проверок.

**Размещение** · локальный Docker, Cloud.ru Container Apps, Object Storage (S3), VM и Managed Kubernetes. VM, PostgreSQL и Kubernetes требуют отдельной настройки. Для многосервисного проекта агент разбирает Docker Compose и собирает компоненты отдельно.

## Быстрый старт

### 1. Установите CLI

Установите Git, Node.js с npm и Docker с Linux-контейнерами. На Windows запустите Docker Desktop. Поддерживаемые версии Node.js указаны в [`package.json`](package.json).

```sh
git clone https://github.com/yung2z/AI-agent.git
cd AI-agent
npm ci
docker info
npm run dev
```

При запуске CLI проверяет `.env` и переменные окружения. Если настроек не хватает, он показывает команду для создания файла и список нужных переменных. После заполнения перезапустите CLI.

Для отдельной проверки без сетевых запросов используйте `npm run dev -- setup-check`. Для проверки доступа к модели используйте `npm run dev -- llm-check`. Эта команда делает реальный запрос к модели.

### 2. Заполните `.env` и добавьте ключ модели

Скопируйте шаблон рядом с `package.json`, если файл ещё не создан. В PowerShell используйте `Copy-Item .env.example .env`, в Linux и macOS — `cp .env.example .env`.

**GigaChat.** Получите ключ авторизации в кабинете GigaChat API и заполните эти строки. Уровень доступа в примере указан для физлиц. CLI получает временный токен самостоятельно. [Авторизация GigaChat](https://developers.sber.ru/docs/ru/gigachat/api/reference/rest/post-token)

```dotenv
DEPLOY_AGENT_EXECUTOR=local
LLM_PROVIDER=gigachat
GIGACHAT_CREDENTIALS=
GIGACHAT_MODEL=GigaChat-3-Ultra
GIGACHAT_SCOPE=GIGACHAT_API_PERS
GIGACHAT_VERIFY_SSL_CERTS=true
```

**Cloud.ru Foundation Models.** Откройте **AI Factory → Foundation Models → API-ключи**, создайте ключ и разрешите нужную модель. Укажите `LLM_PROVIDER=cloudru`, секрет ключа в `LLM_API_KEY` и идентификатор модели в `LLM_MODEL`. Для запросов агента по этому пути заполните `DEPLOY_POLICY_FILE` с актуальным тарифом модели. [Создание API-ключа](https://cloud.ru/docs/foundation-models/ug/topics/guides__api-keys-create) · [Пример политики и полный блок переменных](docs/cloudru-setup.md#cloudru-foundation-models)

### 3. Подключите аккаунт Cloud.ru для публикации

1. В [консоли Cloud.ru](https://console.cloud.ru/) выберите проект и скопируйте его UUID. В разделе **Пользователи → Сервисные аккаунты** создайте аккаунт деплоя для этого проекта.
2. Назначьте права на используемые сервисы. Для контейнера понадобятся права на загрузку образов в Artifact Registry и создание или обновление сервиса в Container Apps. Для S3 нужны права на загрузку объектов и настройку сайта. [Роли по сценариям](docs/cloudru-setup.md#сервисный-аккаунт-и-роли)
3. В карточке аккаунта откройте **Учётные данные доступа → Ключи доступа**. Создайте ключ и сохраните его секрет сразу. В Artifact Registry скопируйте домен реестра. Для S3 дополнительно возьмите ID тенанта из **Object Storage → Параметры работы с API**. [Ключ доступа Cloud.ru](https://cloud.ru/docs/console_api/ug/topics/guides__service_accounts_key-create)

```dotenv
DEPLOY_AGENT_EXECUTOR=cloudru
CLOUDRU_KEY_ID=
CLOUDRU_KEY_SECRET=
CLOUDRU_PROJECT_ID=
CLOUDRU_REGISTRY=your-registry.cr.cloud.ru
# Только для S3
CLOUDRU_S3_TENANT_ID=
```

Замените пример домена на адрес своего реестра без `https://` и пути. CLI требует этот параметр и для S3. Для контейнерного сценария `npm run dev -- cloudru-check` проверяет авторизацию, чтение списка контейнеров и видимость реестра. [Настройка публикации в Cloud.ru](docs/cloudru-setup.md)

### 4. Подключите секрет приложения, если он нужен

В проекте Cloud.ru откройте **Управление → Secret Management** и создайте секрет, например `orders-key`. В настройках переменной запуска `API_KEY` в CLI выберите **Cloud.ru Secret Management** и укажите `scsm://orders-key`. Значение ключа хранится в Cloud.ru и подставляется при запуске контейнера. В локальной проверке его нет. Этот путь поддерживается для одиночных серверных приложений в Container Apps. [Создание секрета](https://cloud.ru/docs/scsm/ug/topics/guides__add-secret) · [Настройка ссылки через JSON и ограничения](docs/full-documentation.md#ссылки-на-секреты-в-container-apps)

Храните ключ модели и ключи сервисного аккаунта в локальном `.env` или окружении процесса. Для ключей самого приложения используйте отдельную настройку запуска. В Git храните только шаблон без значений.

## Пример работы

После `npm run dev` вставьте сообщение целиком.

```text
Размести https://github.com/render-examples/express-hello-world в Container Apps.
Бюджет до 100 рублей на неделю. Холодный старт допустим.
```

Агент объяснит предложенный способ размещения. На этом шаге можно спросить «Почему Container Apps?» или написать «Сократи срок до трёх дней, бюджет оставь прежним». Нажмите Enter, когда план устраивает. После сборки CLI покажет смету и запросит подтверждение публикации. После успешной проверки откройте HTTPS-адрес. Команда `проекты` в начальном поле откроет список приложений и действия, включая удаление с подтверждением.

## Короткие кейсы

| Проект | Что попробовать |
| --- | --- |
| [React Todo](https://github.com/mdn/todo-react) | «Хочу на S3, до 100 рублей на месяц». Затем спросите, что изменится, если выбрать контейнер. |
| [Express Hello World](https://github.com/render-examples/express-hello-world) | Локальная проверка или публикация одного сервера в Container Apps. |
| [React + Express](https://github.com/crsandeep/simple-react-full-stack) | Попросите разместить фронтенд и API вместе. Проверьте запуск одного HTTP-сервиса. |
| [Miniflux](https://github.com/miniflux/v2) | Сервер на Go с PostgreSQL. Уточните, как подключить базу. |
| [FastAPI Fullstack](https://github.com/fastapi/full-stack-fastapi-template) | Обсудите размещение компонентов Compose в Managed Kubernetes. Живая облачная проверка этого репозитория ещё требуется. |
| [Telegram-бот](https://github.com/n3d1117/chatgpt-telegram-bot) | Обсудите режим запуска и переменные приложения. Для проверки нужен доступ к Telegram API и ключи самого бота. |

## Документация

- [Настройка Cloud.ru, модели, прав и бюджета](docs/cloudru-setup.md)
- [Полное руководство по деплою, истории, обновлению и CI](docs/full-documentation.md)
- [Схемы LangGraph, согласования и публикации](docs/langgraph.md)
- [Системный дизайн, архитектура и дерево решений](docs/system-design/System-Design.md) · [Материалы Draw.io](docs/system-design/System-Design.drawio)
- [Форматы конфигурации и инфраструктурные сценарии](docs/deployment.md) · [Проверка Managed Kubernetes](docs/manual-kubernetes-check.md)
- [Безопасность](SECURITY.md)
