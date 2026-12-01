const table = document.querySelector('#contracts');
const count = document.querySelector('#document-count');
const status = document.querySelector('#registry-status');
const fields = ['number', 'date', 'amount', 'parties'];
let contracts = null;

function showEmpty(message) {
  const row = document.createElement('tr');
  const cell = document.createElement('td');
  cell.colSpan = fields.length + 1;
  cell.className = 'empty';
  cell.textContent = message;
  row.append(cell);
  table.replaceChildren(row);
}

async function deleteContract(contract, row, button) {
  const label = contract.number ? 'договор «' + contract.number + '»' : 'выбранный договор';
  if (!window.confirm('Удалить ' + label + ' и его исходный файл?')) return;

  button.disabled = true;
  status.textContent = '';
  try {
    const response = await fetch('/api/contracts/' + encodeURIComponent(contract.id), { method: 'DELETE' });
    if (!response.ok) throw new Error('Запрос на удаление завершился ошибкой.');
    contracts = contracts.filter(({ id }) => id !== contract.id);
    count.textContent = contracts.length;
    row.remove();
    if (!contracts.length) showEmpty('В реестре пока нет договоров.');
    status.dataset.error = 'false';
    status.textContent = 'Договор удалён.';
  } catch {
    status.dataset.error = 'true';
    status.textContent = 'Не удалось удалить договор. Попробуйте ещё раз.';
    button.disabled = false;
  }
}

function renderContracts() {
  count.textContent = contracts.length;
  if (!contracts.length) {
    showEmpty('В реестре пока нет договоров.');
    return;
  }

  const rows = document.createDocumentFragment();
  for (const contract of contracts) {
    const row = document.createElement('tr');
    for (const field of fields) {
      const cell = row.insertCell();
      const value = contract[field] ?? 'Не найдено';
      if (field === 'number') {
        const link = document.createElement('a');
        link.href = '/?document=' + encodeURIComponent(contract.id);
        link.textContent = value;
        link.setAttribute('aria-label', 'Открыть договор: ' + (contract.number ?? 'номер не найден'));
        cell.append(link);
      } else {
        cell.textContent = value;
      }
    }
    const actions = row.insertCell();
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'delete-button';
    button.textContent = 'Удалить';
    button.setAttribute('aria-label', 'Удалить договор ' + (contract.number ?? 'без номера'));
    button.addEventListener('click', () => deleteContract(contract, row, button));
    actions.append(button);
    rows.append(row);
  }
  table.replaceChildren(rows);
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

async function loadContracts() {
  contracts = await fetchJson('/api/contracts');
  renderContracts();
}

loadContracts().catch(() => showEmpty('Не удалось загрузить реестр. Обновите страницу.'));
