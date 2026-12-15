# Реестр договоров

На странице «Главная» можно загрузить русскоязычный PDF с текстовым слоем или DOCX размером до 10 МБ. Слева показаны миниатюры и номера страниц, по центру — документ, справа — найденные поля. Нажатие на поле прокручивает документ к жёлтой подсветке. PDF отображается с исходной вёрсткой, DOCX — в виде текста.

При первом открытии нажмите «Создать аккаунт». На странице «Реестр» отображаются договоры текущего аккаунта, начиная с последних. Ссылка в колонке «Номер» открывает договор. Кнопка «Скачать оригинал» возвращает исходный файл.

Чтобы отправить копии, нажмите «Передать документы» в реестре, отметьте нужные договоры и укажите логин получателя. Получатель увидит отдельные записи с файлами и подсветкой. Оригиналы останутся в реестре отправителя.

## Запуск через Docker Compose

В каталоге проекта выполните:

```sh
docker compose up --build
```

Откройте http://localhost:3000. PostgreSQL хранит записи в томе `contracts_data`.

## Настройки сервера

Настройки HTTP, PostgreSQL, сессий и обработки файлов находятся в `config.js`. Переменные окружения `HOST`, `PORT`, `DATABASE_URL` и `SECURE_COOKIES` читаются при запуске. При изменении лимита загрузки обновите также проверку в `public/app.js` и подпись в `public/index.html`. Лимиты чтения PDF и DOCX находятся в `extract.py`.

## Запуск без Docker

Понадобятся Node.js 22+, Python 3.11 (как в Docker), `pdftotext` и `pdftoppm` из пакета `poppler-utils`, а также запущенный PostgreSQL с созданной базой. Приложение создаёт и обновляет таблицу при старте. Пользователю базы нужны права на создание таблицы и владение существующей таблицей при обновлении схемы.

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
npm install
DATABASE_URL='postgres://username:password@localhost:5432/contracts' npm start
```

## Договоры из версии без аккаунтов

Эти записи остаются в базе без владельца. Чтобы перенести их в личный реестр, создайте нужный аккаунт и откройте `docker compose exec db psql -U contracts -d contracts`. В SQL ниже замените `мой_логин` на логин аккаунта и укажите нужные идентификаторы.

```sql
SELECT id, number, filename FROM contracts WHERE account_id IS NULL ORDER BY id;

UPDATE contracts AS contract
SET account_id = account.id
FROM accounts AS account
WHERE account.username = 'мой_логин'
  AND contract.account_id IS NULL
  AND contract.id IN (1, 2);
```
