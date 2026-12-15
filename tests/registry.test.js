import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../public/registry.js', import.meta.url), 'utf8');
const contracts = [{ id: '10', number: 'А-10' }, { id: '11', number: null }];

// Минимальная модель DOM для событий формы и строк реестра.
class Element {
  children = [];
  handlers = {};
  dataset = {};

  addEventListener(event, handler) { this.handlers[event] = handler; }
  click() { return this.handlers.click(); }
  submit() { return this.handlers.submit({ preventDefault() {} }); }
  focus() {}
  reset() {}
  setAttribute(name, value) { this[name] = value; }
  showModal() { this.open = true; }
  close() { this.open = false; }

  append(...items) {
    for (const item of items) {
      item.parent = this;
      this.children.push(item);
    }
  }

  replaceChildren(item) {
    this.children = [];
    this.append(...(item.fragment ? item.children : [item]));
  }

  insertCell() {
    const cell = new Element();
    this.append(cell);
    return cell;
  }

  querySelector() { return this.children[0]?.children[0]; }

  remove() {
    this.parent.children = this.parent.children.filter((item) => item !== this);
  }
}

async function registry(records, { confirm = true, success = true } = {}) {
  const elements = {};
  const requests = [];
  const document = {
    querySelector(selector) { return elements[selector] ??= new Element(); },
    createElement() { return new Element(); },
    createTextNode(value) { return { textContent: value }; },
    createDocumentFragment() { return Object.assign(new Element(), { fragment: true }); },
  };
  class FormData {
    getAll(name) {
      return elements['#transfer-documents'].children
        .map((label) => label.children[0])
        .filter((input) => input.checked && input.name === name)
        .map((input) => input.value);
    }
  }
  async function fetch(url, options) {
    if (!options) return { ok: true, json: async () => records };
    requests.push({ url, ...options });
    const data = success ? { username: 'boris', copiedCount: 2 } : { error: 'Ошибка передачи' };
    return { ok: success, json: async () => data };
  }
  runInNewContext(script, { document, fetch, window: { confirm: () => confirm }, FormData });
  await setImmediate();
  return { elements, requests, rows: elements['#contracts'].children };
}

test('В пустом реестре передача недоступна', async () => {
  const { elements, rows } = await registry([]);
  assert.equal(elements['#open-transfer'].disabled, true);
  assert.match(rows[0].children[0].textContent, /нет договоров/);
});

test('Договор без номера открывается по идентификатору', async () => {
  const { rows } = await registry(contracts);
  const link = rows[1].children[0].children[0];
  assert.equal(link.textContent, 'Не найдено');
  assert.equal(link.href, '/?document=11');
});

test('Отмена удаления сохраняет договор без запроса к API', async () => {
  const { rows, requests } = await registry(contracts, { confirm: false });
  await rows[0].children[4].children[0].click();
  assert.equal(requests.length, 0);
  assert.equal(rows.length, 2);
});

test('После удаления последней записи передача отключается', async () => {
  const { elements, rows, requests } = await registry([contracts[0]]);
  await rows[0].children[4].children[0].click();
  assert.equal(requests[0].method, 'DELETE');
  assert.equal(requests[0].url, '/api/contracts/10');
  assert.equal(elements['#open-transfer'].disabled, true);
});

test('Без выбора договоров форма показывает ошибку', async () => {
  const { elements, requests } = await registry(contracts);
  elements['#open-transfer'].click();
  await elements['#transfer-form'].submit();
  assert.match(elements['#transfer-status'].textContent, /Выберите/);
  assert.equal(requests.length, 0);
});

test('Передача отправляет выбранные ID одним запросом и сохраняет строки отправителя', async () => {
  const { elements, requests } = await registry(contracts);
  elements['#open-transfer'].click();
  elements['#transfer-username'].value = 'boris';
  for (const label of elements['#transfer-documents'].children) label.children[0].checked = true;
  await elements['#transfer-form'].submit();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/contracts/transfer');
  assert.equal(requests[0].method, 'POST');
  assert.deepEqual(JSON.parse(requests[0].body), { username: 'boris', ids: ['10', '11'] });
  assert.equal(elements['#contracts'].children.length, 2);
  assert.equal(elements['#transfer-dialog'].open, false);
});

test('При отказе API выбор сохраняется, форму можно отправить повторно', async () => {
  const { elements } = await registry(contracts, { success: false });
  elements['#open-transfer'].click();
  const checkbox = elements['#transfer-documents'].children[0].children[0];
  checkbox.checked = true;
  await elements['#transfer-form'].submit();
  assert.equal(elements['#transfer-dialog'].open, true);
  assert.equal(elements['#transfer-status'].textContent, 'Ошибка передачи');
  assert.equal(elements['#transfer-submit'].disabled, false);
  assert.equal(checkbox.checked, true);
});
