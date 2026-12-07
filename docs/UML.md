# Архитектура проекта (UML)

Ниже представлена актуальная архитектура проекта `neowise-candidate-triage-starter`.

## Компоненты и зависимости

```mermaid
flowchart LR
    UI["index.html<br/>Веб-интерфейс менеджера"] -->|"POST /api/triage<br/>GET /"| Server["server.mjs<br/>HTTP-сервер и валидатор"]
    Server -->|"classify(text, { signal })<br/>таймаут 300 мс"| MockAI["mock-ai.mjs<br/>Имитатор модели"]
    Tests["server.test.mjs<br/>node --test"] -->|"createTriageServer()"| Server
```

## Последовательность обработки `POST /api/triage`

```mermaid
sequenceDiagram
    actor Manager as Менеджер (index.html)
    participant Server as server.mjs
    participant AI as mock-ai.mjs

    Manager->>Manager: clearDraft() и блокировка кнопки
    Manager->>Server: POST /api/triage { text }
    Server->>Server: readRequestText() + parseTriageInput()
    alt Невалидный JSON или пустой/нестроковый text
        Server-->>Manager: HTTP 400 { status: "invalid_input" }
        Manager->>Manager: clearDraft() + сообщение об ошибке ввода
    else Вход валиден
        Server->>AI: classify(text, { signal }) с лимитом 300 мс
        alt Таймаут / ошибка / битый JSON / невалидная тема или черновик
            Server-->>Manager: HTTP 200 { status: "manual_review", topic: null, draft: null }
            Manager->>Manager: clearDraft() + сообщение о ручном разборе
        else Контракт модели валиден
            Server-->>Manager: HTTP 200 { status: "ready", topic, draft }
            Manager->>Manager: Показ темы и черновика
        end
    end
```
