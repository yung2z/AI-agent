# Проверка Kubernetes в Cloud.ru через CLI

CLI умеет создавать новый Managed Kubernetes, ожидать его готовности и размещать
приложение из нескольких компонентов. Создание может занять около часа,
подготовка рабочих узлов — ещё до 30 минут. Общий срок команды ограничен двумя
часами. Статус создания запрашивается раз в минуту, временные ошибки чтения
повторяются в пределах этого срока.

Исходники и образы подготавливаются через Docker на компьютере, где запущен CLI.
Рабочее приложение, база, очередь и worker запускаются в Cloud.ru. Образы
публикуются в Artifact Registry после готовности кластера и рабочих узлов.

В реальном запуске 11 ноября создание было принято API, но кластер оставался
PROVISIONING до таймаута. Приложение в этом облачном запуске не разместилось.
Ресурсы теста удалены. Команды ниже описывают воспроизводимый сценарий для
повторной проверки после выяснения причины подготовки кластера.

## 1. Настройки автоматического создания

В `.env` задайте `CLOUDRU_KUBERNETES_FILE`. В текущем окружении он уже указывает
на `.deploy-agent/kubernetes-test-settings.json`. Конфигурация содержит UUID проекта,
сервисного аккаунта кластера, зоны, подсети и размеров мастер-узла и рабочего узла.
CLI сверяет их доступность и актуальные тарифы перед созданием ресурсов.

Для нового кластера выполните в PowerShell

```powershell
cd C:\Users\yung\Desktop\CODE\AI-agent
$configPath = ".deploy-agent/kubernetes-test-settings.json"
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$clusterSettings = Get-Content $configPath -Raw | ConvertFrom-Json
$clusterSettings.PSObject.Properties.Remove("existingClusterId")
$clusterSettings.PSObject.Properties.Remove("apiTunnelPort")
$clusterSettings.apiNetwork = "NETWORK_TYPE_PUBLIC"
$clusterSettings.testHours = 2
$clusterSettings.testBudgetRub = 1000
[IO.File]::WriteAllText((Join-Path $PWD.Path $configPath), ($clusterSettings | ConvertTo-Json -Depth 10), $utf8NoBom)
```

В текущем окружении эта настройка уже выполнена. Для использования существующего
готового кластера можно задать `existingClusterId`. Его API должен быть доступен
с компьютера CLI. Для частного API потребуется соединение с сетью кластера.

## 2. Переменные тестовой базы данных

Команды создадут случайный пароль новой тестовой БД и локальный файл параметров.

```powershell
$databasePassword = [Guid]::NewGuid().ToString("N")
$databaseUrl = "postgresql://app:${databasePassword}@db:5432/app"
$runtime = @{
    api = @{ DATABASE_URL = $databaseUrl }
    worker = @{ DATABASE_URL = $databaseUrl }
    db = @{ POSTGRES_PASSWORD = $databasePassword }
}
[IO.File]::WriteAllText((Join-Path $PWD.Path ".deploy-agent/k8s-runtime-env.json"), ($runtime | ConvertTo-Json -Depth 4), $utf8NoBom)
```

## 3. Запуск через агент

```powershell
npm run dev -- deploy .\examples\microservices --target managed-kubernetes --service frontend --port 8080 --runtime-env-file .deploy-agent/k8s-runtime-env.json
```

На вопрос о бюджете введите `1000 рублей на два часа`, подтвердите распознанные
сумму и срок, затем показанную смету короткого теста. Параметры владельца
`testHours` и `testBudgetRub` задают двухчасовой расчёт и предел одобряемой сметы
1000 ₽. После завершения команды кластер продолжает оплачиваться до удаления
через `deploy-cleanup`.
Перед созданием ресурсов агент покажет рассчитанную стоимость.

Агент создаёт кластер, ожидает его готовности, создаёт рабочие узлы, загружает
образы и запускает пять компонентов. При выборе существующего кластера создаётся
дополнительная группа рабочих узлов приложения. Проверены ожидание 40 минут,
готовность на 60-й минуте и повтор после временной ошибки API с искусственным
продвижением времени.

В конце появятся ID задания и адрес приложения. Текущий Kubernetes-путь выдаёт
HTTP-адрес балансировщика. Подключение HTTPS для этого пути остаётся отдельным
пунктом MVP. Container Apps и S3 дают технические HTTPS-адреса.

## 4. Проверка результата

Подставьте ID задания, выданный агентом.

```powershell
$jobId = Read-Host "ID задания, выданный агентом после деплоя"
npm run dev -- kubernetes-status $jobId
npm run dev -- history $jobId
```

У всех пяти компонентов ожидается готовность. Откройте выданный адрес в браузере.
Для проверки полной цепочки обработки выполните

```powershell
$applicationUrl = Read-Host "Адрес приложения из результата деплоя"
$task = Invoke-RestMethod -Uri "$applicationUrl/api/tasks" -Method Post
Start-Sleep -Seconds 5
Invoke-RestMethod -Uri "$applicationUrl/api/tasks/$($task.id)"
```

Ожидается `status` со значением `completed`. Запрос проходит через frontend, API,
очередь, worker и PostgreSQL.

## 5. Очистка теста

Следующая команда удаляет тестовое приложение и его данные, группу рабочих
узлов этого задания, балансировщик и опубликованные образы. У существующего
кластера сохраняется отдельный жизненный цикл владельца.

```powershell
npm run dev -- deploy-cleanup $jobId --purge-data
```

Окончание двухчасового окна учитывается при запуске очистки. Очистку после
проверки выполняет оператор этой командой.
