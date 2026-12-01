const form = document.querySelector('#upload-form');
const input = document.querySelector('#document');
const submit = form.querySelector('button');
const status = document.querySelector('#upload-status');
const fileTitle = document.querySelector('#document-name');
const download = document.querySelector('#download');
const pageNav = document.querySelector('#page-nav');
const viewport = document.querySelector('#viewport');
const empty = document.querySelector('#document-empty');
const pageList = document.querySelector('#document-pages');
const fieldList = document.querySelector('#fields');
const fieldNames = { number: 'Номер', date: 'Дата', amount: 'Сумма', parties: 'Стороны' };

let pageElements = [];
let pageButtons = [];
let activePage = -1;
let activeField = null;

function showStatus(message, error = false) {
  status.textContent = message;
  status.dataset.error = error;
}

function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

function renderFields(contract) {
  activeField = null;
  fieldList.replaceChildren();
  for (const [field, label] of Object.entries(fieldNames)) {
    const value = contract?.[field];
    const item = element('div', 'field');
    const title = element('dt', null, label);
    const detail = element('dd');
    const selector = '[data-field~="' + field + '"]';
    if (value && pageList.querySelector(selector)) {
      const button = element('button', 'field-button', value);
      button.type = 'button';
      button.setAttribute('aria-label', label + ': ' + value + '. Показать в документе');
      const selected = pageList.dataset.activeField === field;
      button.setAttribute('aria-pressed', String(selected));
      if (selected) activeField = button;
      button.addEventListener('click', () => {
        activeField?.setAttribute('aria-pressed', 'false');
        activeField = button;
        button.setAttribute('aria-pressed', 'true');
        pageList.dataset.activeField = field;
        jumpTo(pageList.querySelector(selector));
      });
      detail.append(button);
    } else {
      detail.append(element('span', 'field-value', value ?? (contract ? 'Не найдено' : '—')));
    }
    item.append(title, detail);
    fieldList.append(item);
  }
}

function updateCurrentPage() {
  if (!pageElements.length) return;
  const top = viewport.getBoundingClientRect().top;
  const firstVisible = pageElements.findIndex((page) => page.getBoundingClientRect().bottom > top + 32);
  const index = firstVisible < 0 ? pageElements.length - 1 : firstVisible;
  if (index === activePage) return;

  pageButtons[activePage]?.removeAttribute('aria-current');
  activePage = index;
  const button = pageButtons[index];
  button.setAttribute('aria-current', 'page');
  const area = pageNav.getBoundingClientRect();
  const selected = button.getBoundingClientRect();
  if (selected.top < area.top || selected.bottom > area.bottom) pageNav.scrollTop += selected.top - area.top;
  if (selected.left < area.left || selected.right > area.right) pageNav.scrollLeft += selected.left - area.left;
}

function jumpTo(target, align = 'center') {
  if (!target) return;
  const bounds = target.getBoundingClientRect();
  const area = viewport.getBoundingClientRect();
  const offset = align === 'start' ? 16 : (viewport.clientHeight - bounds.height) / 2;
  viewport.scrollTop += bounds.top - area.top - Math.max(16, offset);
  updateCurrentPage();
  if (area.top + Math.min(180, area.height) > window.innerHeight) {
    viewport.scrollIntoView({ block: 'nearest' });
  }
}

function addPdfPage(page, thumbnail, data, url, number, marks) {
  const image = element('img', 'pdf-image');
  image.src = url;
  image.alt = 'Страница ' + number;
  image.loading = 'lazy';
  image.addEventListener('error', () => {
    image.hidden = true;
    page.querySelectorAll('.pdf-highlight').forEach((mark) => mark.remove());
    page.classList.add('page-fallback');
    page.append(element('p', 'page-error', 'Не удалось отобразить PDF. Показан текст страницы.'));
    const fallback = element('div', 'document-text');
    addTextPage(fallback, data.text, marks);
    page.append(fallback);
    if (page.isConnected) renderFields(currentContract);
  });
  if (data.width > 0 && data.height > 0) page.style.aspectRatio = data.width + ' / ' + data.height;
  page.append(image);
  for (const mark of marks) {
    for (const [left, top, width, height] of mark.boxes ?? []) {
      const highlight = element('span', 'pdf-highlight');
      highlight.dataset.field = mark.field;
      highlight.setAttribute('aria-hidden', 'true');
      Object.assign(highlight.style, {
        left: left * 100 + '%', top: top * 100 + '%',
        width: width * 100 + '%', height: height * 100 + '%',
      });
      page.append(highlight);
    }
  }
  const small = element('img', 'thumbnail-image');
  small.src = url;
  small.alt = '';
  small.loading = 'lazy';
  thumbnail.append(small);
}

function addTextPage(page, text, marks) {
  const characters = Array.from(text);
  const points = new Set([0, characters.length]);
  for (const mark of marks) {
    points.add(mark.start);
    points.add(mark.end);
  }
  const boundaries = [...points].sort((a, b) => a - b);
  for (let index = 1; index < boundaries.length; index += 1) {
    const start = boundaries[index - 1];
    const end = boundaries[index];
    const value = characters.slice(start, end).join('');
    const matching = marks.filter((mark) => mark.start < end && mark.end > start);
    if (matching.length) {
      const highlight = element('mark', null, value);
      highlight.dataset.field = matching.map((mark) => mark.field).join(' ');
      page.append(highlight);
    } else {
      page.append(value);
    }
  }
}

let currentContract = null;
function renderContract(contract) {
  currentContract = contract;
  pageElements = [];
  pageButtons = [];
  activePage = -1;
  activeField = null;
  delete pageList.dataset.activeField;
  pageList.replaceChildren();
  pageNav.replaceChildren();
  fileTitle.textContent = contract.filename ?? 'Договор ' + (contract.number ?? '№ ' + contract.id);
  const api = '/api/contracts/' + encodeURIComponent(contract.id);
  download.hidden = !contract.filename;
  if (contract.filename) download.href = api + '/file';
  empty.hidden = Boolean(contract.preview);
  pageList.hidden = !contract.preview;
  if (!contract.preview) {
    empty.firstElementChild.textContent = 'Исходный файл этой записи отсутствует. Загрузите договор, чтобы просмотреть его.';
    renderFields(contract);
    return;
  }

  const { pages, anchors } = contract.preview;
  const marksByPage = new Map();
  for (const [field, references] of Object.entries(anchors)) {
    for (const reference of references) {
      if (!marksByPage.has(reference.page)) marksByPage.set(reference.page, []);
      marksByPage.get(reference.page).push({ ...reference, field });
    }
  }

  pages.forEach((data, index) => {
    const number = index + 1;
    const marks = marksByPage.get(number) ?? [];
    const pdf = contract.format === 'pdf';
    const page = element('section', pdf ? 'sheet pdf-sheet' : 'sheet document-text');
    page.setAttribute('aria-label', 'Страница ' + number);
    const button = element('button', 'page-button');
    button.type = 'button';
    button.setAttribute('aria-label', 'Страница ' + number);
    button.addEventListener('click', () => jumpTo(page, 'start'));
    if (pdf) {
      addPdfPage(page, button, data, api + '/pages/' + number, number, marks);
    } else {
      const mini = element('span', 'thumbnail-text', data.text.slice(0, 180));
      mini.setAttribute('aria-hidden', 'true');
      button.append(mini);
      addTextPage(page, data.text, marks);
    }
    button.append(element('span', 'page-number', String(number)));
    pageNav.append(button);
    pageList.append(page);
    pageButtons.push(button);
    pageElements.push(page);
  });
  pageNav.scrollTop = 0;
  pageNav.scrollLeft = 0;
  viewport.scrollTop = 0;
  renderFields(contract);
  updateCurrentPage();
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

async function openContract(id) {
  const contract = await fetchJson('/api/contracts/' + encodeURIComponent(id));
  renderContract(contract);
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const file = input.files[0];
  if (!file) return;
  const format = file.name.split('.').at(-1).toLowerCase();
  if (!file.name.includes('.') || !['pdf', 'docx'].includes(format)) {
    showStatus('Выберите файл PDF или DOCX.', true);
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    showStatus('Размер файла превышает 10 МБ.', true);
    return;
  }

  input.disabled = true;
  submit.disabled = true;
  showStatus('Извлекаем данные из договора…');
  try {
    const params = new URLSearchParams({ format, filename: file.name });
    const { id } = await fetchJson('/api/contracts?' + params, { method: 'POST', body: file });
    form.reset();
    history.replaceState(null, '', '/?document=' + encodeURIComponent(id));
    try {
      await openContract(id);
      showStatus('Договор сохранён в реестре.');
    } catch {
      showStatus('Договор сохранён. Обновите страницу, чтобы открыть его.', true);
    }
  } catch (error) {
    showStatus(error instanceof TypeError ? 'Не удалось подключиться к серверу.' : error.message, true);
  } finally {
    input.disabled = false;
    submit.disabled = false;
  }
});

input.addEventListener('change', () => showStatus(''));
viewport.addEventListener('scroll', updateCurrentPage, { passive: true });
window.addEventListener('resize', updateCurrentPage);
renderFields(null);

const id = new URLSearchParams(location.search).get('document');
if (id) {
  input.disabled = true;
  submit.disabled = true;
  empty.firstElementChild.textContent = 'Открываем договор…';
  openContract(id).catch((error) => {
    empty.firstElementChild.textContent = error instanceof TypeError ? 'Не удалось подключиться к серверу.' : error.message;
  }).finally(() => {
    input.disabled = false;
    submit.disabled = false;
  });
}
