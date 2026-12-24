# Настройка модели и Cloud.ru

## Сервисный аккаунт и роли

Создайте сервисный аккаунт в проекте, где будете размещать приложения. В форме ролей используйте «Пользователь сервисов» и назначьте только права для выбранного сценария. Key ID и Key Secret создаются в карточке аккаунта. UUID самого аккаунта пригодится при настройке кластера, а UUID проекта указывается в `CLOUDRU_PROJECT_ID`.

| Сценарий | Роли |
| --- | --- |
| [Образы в Artifact Registry](https://cloud.ru/docs/artifact-registry-evolution/ug/topics/security) | `ar.registry.editor` для загрузки и скачивания образов. Для автоматической очистки нужен `ar.admin` на выделенном реестре. |
| [Container Apps](https://cloud.ru/docs/container-apps-evolution/ug/topics/security) | `serverless-containers.editor` для создания и обновления. Для удаления сервиса, включая автоматическую очистку, нужен `serverless-containers.admin`. |
| [Статика в S3](https://cloud.ru/docs/s3e/ug/topics/security__role) | В живом тесте использовался `s3e.admin`. Эта роль обходит Bucket Policy и ACL. Для ограничения доступа проверьте операции CLI с `s3e.editor` и `s3e.editor-acl` в отдельном проекте. |
| VM и Managed PostgreSQL | `eiv.admin` для операций с VM и `dbaas.postgres.admin` для управления кластерами БД. [Конфигурация и ограничения](deployment.md) |
| [Managed Kubernetes](manual-kubernetes-check.md) | `k8s.admin` для аккаунта деплоя. Кластер использует свой аккаунт. В тестовой конфигурации у него были `k8s.user`, `nlb.user`, `vpc.user` и `ar.registry.viewer`. [Роли аккаунта кластера](https://cloud.ru/docs/kubernetes-evolution/ug/topics/concepts__roles-for-cluster-sa) |

Для VM и Managed PostgreSQL используйте `CLOUDRU_INFRASTRUCTURE_FILE` ([пример JSON](../examples/cloudru-infrastructure.example.json)), для Kubernetes — `CLOUDRU_KUBERNETES_FILE` ([настройка](manual-kubernetes-check.md)). Для Container Apps и S3 достаточно заполнить параметры соответствующего сценария из [быстрого старта](../README.md#быстрый-старт).

## Cloud.ru Foundation Models

Создайте API-ключ в AI Factory, разрешите выбранную модель и запишите её точный идентификатор. [Официальная инструкция](https://cloud.ru/docs/foundation-models/ug/topics/guides__api-keys-create)

```dotenv
LLM_PROVIDER=cloudru
LLM_BASE_URL=https://foundation-models.api.cloud.ru/v1
LLM_API_KEY=<секрет API-ключа Foundation Models>
LLM_MODEL=<идентификатор разрешённой модели>
DEPLOY_POLICY_FILE=C:/secure/deployment-policy.json
```

Для платной модели владелец должен подтвердить [тариф](https://cloud.ru/documents/tariffs/evolution/foundation-models).
Создайте файл политики вне репозитория по указанному пути и замените все значения в угловых скобках.

```json
{
  "allowedProjectIds": ["<CLOUDRU_PROJECT_ID>"],
  "allowedRegistries": ["<CLOUDRU_REGISTRY>"],
  "llmTariff": {
    "provider": "cloudru",
    "model": "<LLM_MODEL>",
    "source": "https://cloud.ru/documents/tariffs/evolution/foundation-models",
    "checkedAt": "<время проверки UTC в формате YYYY-MM-DDTHH:mm:ssZ>",
    "inputNanoRublesPerMillion": "<ставка за входные токены>",
    "outputNanoRublesPerMillion": "<ставка за выходные токены>"
  }
}
```

Для каждой ставки умножьте цену в рублях за миллион токенов на 1 000 000 000.
Запишите целое число в кавычках без пробелов. Срок действия проверки — 24 часа.
Без актуального тарифа агент может отклонить запрос к платной модели.
[Схема политики](../src/security/deployment-policy.ts) · [Проверка тарифа](../src/llm/pricing.ts)

## Проверка средств Cloud.ru

Перед публикацией CLI показывает оценку за выбранный срок с разовыми расходами.
Вводить баланс не требуется. Для S3 расходы рассчитываются и списываются каждый час по фактическому потреблению.
Если остаток известен, CLI показывает сумму пополнения на весь срок. При нуле запуск останавливается.
Положительный остаток меньше сметы вызывает предупреждение. Бюджет проекта проверяется отдельно.

По желанию для облачных `deploy`, `update` и `infrastructure-resume --yes`
передайте свежий остаток через `--available-rub 250.50` или настройте
`CLOUDRU_FUNDS_FILE` для получения суммы из внешней системы. Формат JSON — `projectId` (UUID проекта),
`checkedAt` (дата и время ISO 8601 с часовым поясом), `availableKopecks`
(целое число копеек). Снимок действует 15 минут. Приоритет у параметра CLI.
Файл храните вне репозитория приложения. Публичный [API биллинга](https://cloud.ru/docs/billing/ug/topics/api-ref)
описывает потребление, автоматическое получение остатка в CLI пока недоступно.
