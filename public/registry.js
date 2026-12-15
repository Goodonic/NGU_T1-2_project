const table = document.querySelector('#contracts');
const status = document.querySelector('#registry-status');
const openTransferButton = document.querySelector('#open-transfer');
const transferDialog = document.querySelector('#transfer-dialog');
const transferForm = document.querySelector('#transfer-form');
const transferUsername = document.querySelector('#transfer-username');
const transferSelection = document.querySelector('#transfer-selection');
const transferDocuments = document.querySelector('#transfer-documents');
const transferStatus = document.querySelector('#transfer-status');
const transferCancel = document.querySelector('#transfer-cancel');
const transferSubmit = document.querySelector('#transfer-submit');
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

function removeFromRegistry(contract, row) {
  contracts = contracts.filter(({ id }) => id !== contract.id);
  openTransferButton.disabled = !contracts.length;
  row.remove();
  if (!contracts.length) showEmpty('В реестре пока нет договоров.');
}

async function deleteContract(contract, row, button) {
  const label = contract.number ? 'договор «' + contract.number + '»' : 'выбранный договор';
  if (!window.confirm('Удалить ' + label + ' и его исходный файл?')) return;

  button.disabled = true;
  status.textContent = '';
  try {
    const response = await fetch('/api/contracts/' + encodeURIComponent(contract.id), { method: 'DELETE' });
    if (!response.ok) throw new Error('Запрос на удаление завершился ошибкой.');
    removeFromRegistry(contract, row);
    status.dataset.error = 'false';
    status.textContent = 'Договор удалён.';
  } catch {
    status.dataset.error = 'true';
    status.textContent = 'Не удалось удалить договор. Попробуйте ещё раз.';
    button.disabled = false;
  }
}

function openTransfer() {
  transferForm.reset();
  transferStatus.textContent = '';
  const options = document.createDocumentFragment();
  for (const contract of contracts) {
    const option = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.name = 'ids';
    checkbox.value = contract.id;
    const name = contract.number ? 'Договор «' + contract.number + '»' : 'Договор без номера · ID ' + contract.id;
    const description = [name, contract.date, contract.parties].filter(Boolean).join(' · ');
    option.append(checkbox, document.createTextNode(description));
    options.append(option);
  }
  transferDocuments.replaceChildren(options);
  transferDialog.showModal();
}

openTransferButton.addEventListener('click', openTransfer);
transferCancel.addEventListener('click', () => transferDialog.close());
transferDialog.addEventListener('cancel', (event) => {
  if (transferSubmit.disabled) event.preventDefault();
});

transferForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (transferSubmit.disabled) return;
  const ids = new FormData(transferForm).getAll('ids');
  if (!ids.length) {
    transferStatus.textContent = 'Выберите хотя бы один договор.';
    transferDocuments.querySelector('input')?.focus();
    return;
  }
  transferSubmit.disabled = transferCancel.disabled = transferUsername.disabled = transferSelection.disabled = true;
  transferStatus.textContent = '';
  status.textContent = '';
  try {
    const result = await fetchJson('/api/contracts/transfer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: transferUsername.value, ids }),
    });
    transferDialog.close();
    status.dataset.error = 'false';
    status.textContent = 'Копии отправлены аккаунту «' + result.username + '» (' + result.copiedCount + ').';
  } catch (error) {
    transferStatus.textContent = error instanceof TypeError
      ? 'Не удалось подключиться к серверу. Попробуйте ещё раз.'
      : error.message;
  } finally {
    transferSubmit.disabled = transferCancel.disabled = transferUsername.disabled = transferSelection.disabled = false;
    if (transferDialog.open) transferUsername.focus();
  }
});

function renderContracts() {
  openTransferButton.disabled = !contracts.length;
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
