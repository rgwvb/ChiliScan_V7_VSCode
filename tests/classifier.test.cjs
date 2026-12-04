const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { File } = require('node:buffer');
const XLSX = require('../js/xlsx.full.min.js');

const source = fs.readFileSync(path.join(__dirname, '../js/classifier.js'), 'utf8');

function createPage(initialStorage = []) {
  const elements = new Map();
  const storage = new Map(initialStorage);
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        value: '', checked: false, files: [], textContent: '', innerHTML: '',
        hidden: false, disabled: false, dataset: {}, listeners: {},
        addEventListener(type, handler) { this.listeners[type] = handler; }
      });
    }
    return elements.get(id);
  };
  const document = { getElementById: element, querySelectorAll: () => [], documentElement: {} };
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key)
  };
  const window = { confirm: () => false };
  vm.runInNewContext(source, { document, localStorage, window, XLSX, File, console });
  return {
    element, storage, window,
    async event(id, type, target = element(id)) {
      await element(id).listeners[type]({ target });
    }
  };
}

function workbookFile(sheets) {
  const workbook = XLSX.utils.book_new();
  for (const [name, rows] of sheets) {
    XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), name);
  }
  return new File([XLSX.write(workbook, { type: 'array', bookType: 'xlsx' })], 'synthetic.xlsx');
}

function referenceFile({ duplicate = false, tie = false } = {}) {
  return workbookFile([
    ['新鮮', 'F', 0.2],
    ['蟲害', 'P', tie ? 0.2 : 0.6],
    ['腐爛', 'R', tie ? 0.2 : 1]
  ].map(([label, prefix, value]) => {
    const first = duplicate && prefix === 'P' ? 'F1' : `${prefix}1`;
    return [label, [
      ['波長', first, '', `${prefix}2`, `${prefix}3`],
      ...Array.from({ length: 61 }, (_, index) =>
        [600 + index, value - 0.1, value + 0.1, value + 0.05, value + 0.1])
    ]];
  }));
}

async function loadReference(page, correction = 'white', options = {}) {
  const input = page.element('referenceFile');
  input.files = [referenceFile(options)];
  await page.event('referenceFile', 'change');
  page.element('referenceVersion').value = 'synthetic test';
  page.element('referenceCorrection').value = correction;
  page.element('referenceConfirmed').checked = true;
  await page.event('loadReference', 'click');
}

async function query(page, { correction = 'white', mode = 'intensity', count = 61, dark = true, white = true, signal } = {}) {
  const columns = ['波長', ...(white ? ['標準白'] : []), ...(dark && correction === 'dark' ? ['暗訊號'] : []), 'Q1'];
  const value = signal ?? (correction === 'dark' ? 100 + 1000 * 10 ** -0.2 : 1000 * 10 ** -0.2);
  const rows = [columns, ...Array.from({ length: count }, (_, index) =>
    [600 + index, ...(white ? [correction === 'dark' ? 1100 : 1000] : []), ...(dark && correction === 'dark' ? [100] : []), value])];
  const input = page.element('queryFile');
  input.files = [workbookFile([['待測', rows]])];
  await page.event('queryFile', 'change');
  page.element('queryMode').value = mode;
  page.element('queryCorrection').value = correction;
  await page.event('classify', 'click');
}

test('requires confirmation and averages replicate columns only within a uniquely named sample', async () => {
  const page = createPage();
  const input = page.element('referenceFile');
  input.files = [referenceFile()];
  await page.event('referenceFile', 'change');
  page.element('referenceVersion').value = 'synthetic test';
  page.element('referenceCorrection').value = 'white';
  await page.event('loadReference', 'click');
  assert.match(page.element('referenceStatus').textContent, /請先確認/);
  page.element('referenceConfirmed').checked = true;
  await page.event('loadReference', 'click');
  const saved = JSON.parse(page.storage.get('chiliscan-absorbance-binary-reference-v1'));
  assert.equal(saved.samples.length, 9);
  assert.equal(saved.samples[0].values[0], 0.2);
  assert.match(page.element('validationStatus').textContent, /留一測試已暫停/);
  await loadReference(page, 'white', { duplicate: true });
  assert.match(page.element('referenceStatus').textContent, /重複樣本標題/);
});

for (const [correction, mode] of [['white', 'intensity'], ['dark', 'intensity-dark']]) {
  test(`${correction} correction produces RMSE candidates but never a determination`, async () => {
    const page = createPage();
    await loadReference(page, correction);
    await query(page, { correction, mode });
    const result = page.window.chiliCloudAdapter.capture().results[0];
    assert.equal(result.sharedCount, 61);
    assert.equal(result.prediction.label, 'fresh');
    assert.ok(result.prediction.distances.fresh < 1e-12);
    assert.ok(Math.abs(result.prediction.distances.pest - 0.4) < 1e-9);
    assert.match(page.element('resultList').innerHTML, /無法判定／需人工複核/);
    assert.match(page.element('resultList').innerHTML, /候選類別（非判定）/);
  });
}

test('rejects mismatched calibration, missing columns and too few shared wavelengths', async () => {
  const page = createPage();
  await loadReference(page);
  await query(page, { correction: 'dark', mode: 'intensity-dark' });
  assert.match(page.element('queryStatus').textContent, /相同校正方式/);
  await query(page, { white: false });
  assert.match(page.element('queryStatus').textContent, /標準白/);
  await query(page, { count: 39 });
  assert.match(page.element('resultList').innerHTML, /39 個共同有效波長/);
  await query(page, { count: 40 });
  assert.equal(page.window.chiliCloudAdapter.capture().results[0].sharedCount, 40);
});

test('requires dark correction when a raw-intensity file contains a dark-signal column', async () => {
  const page = createPage();
  await loadReference(page);
  const rows = [['波長', '標準白', '暗訊號', 'Q1'],
    ...Array.from({ length: 61 }, (_, index) => [600 + index, 1000, 100, 500])];
  page.element('queryFile').files = [workbookFile([['待測', rows]])];
  await page.event('queryFile', 'change');
  page.element('queryMode').value = 'intensity';
  page.element('queryCorrection').value = 'white';
  await page.event('classify', 'click');
  assert.match(page.element('queryStatus').textContent, /含暗訊號欄/);
  assert.equal(page.element('resultsPanel').hidden, true);
});

test('rejects explicitly named replicate wavelength columns that do not align', async () => {
  const page = createPage();
  await loadReference(page);
  const rows = [['波長', 'Q1', '波長2', ''],
    ...Array.from({ length: 61 }, (_, index) => [600 + index, 0.2, 601 + index, 0.2])];
  page.element('queryFile').files = [workbookFile([['待測', rows]])];
  await page.event('queryFile', 'change');
  page.element('queryMode').value = 'absorbance';
  page.element('queryCorrection').value = 'white';
  await page.event('classify', 'click');
  assert.match(page.element('queryStatus').textContent, /重複量測的波長欄不一致/);
});

test('rejects an empty sample rather than silently omitting it', async () => {
  const page = createPage();
  await loadReference(page);
  const rows = [['波長', 'Q1', 'Q2'],
    ...Array.from({ length: 61 }, (_, index) => [600 + index, 0.2, null])];
  page.element('queryFile').files = [workbookFile([['待測', rows]])];
  await page.event('queryFile', 'change');
  page.element('queryMode').value = 'absorbance';
  page.element('queryCorrection').value = 'white';
  await page.event('classify', 'click');
  assert.match(page.element('queryStatus').textContent, /Q2.*沒有找到.*可用樣本數值/);
  assert.equal(page.element('resultsPanel').hidden, true);
});

test('rejects missing dark data and invalid dark-corrected ratios', async () => {
  const page = createPage();
  await loadReference(page, 'dark');
  await query(page, { correction: 'dark', mode: 'intensity-dark', dark: false });
  assert.match(page.element('queryStatus').textContent, /需要「暗訊號」欄/);
  await query(page, { correction: 'dark', mode: 'intensity-dark', signal: 100 });
  assert.match(page.element('queryStatus').textContent, /沒有找到.*可用樣本數值/);
  assert.equal(page.element('resultsPanel').hidden, true);
});

test('requires older browser references to be reloaded and confirmed', () => {
  const key = 'chiliscan-absorbance-binary-reference-v1';
  const page = createPage([[key, JSON.stringify({ version: 3 })]]);
  assert.match(page.element('referenceStatus').textContent, /舊版參考資料未確認樣本分組/);
  assert.equal(page.storage.has(key), true);
});

test('keeps ties and manually marked mixed states without inventing a classification', async () => {
  const page = createPage();
  await loadReference(page, 'white', { tie: true });
  await query(page);
  let saved = page.window.chiliCloudAdapter.capture();
  assert.equal(saved.results[0].prediction.label, null);
  assert.equal(saved.results[0].prediction.candidates.length, 3);
  await page.event('resultList', 'change', { dataset: { mixedIndex: '0' }, checked: true });
  saved = page.window.chiliCloudAdapter.capture();
  assert.equal(saved.results[0].mixed, true);
  await page.window.chiliCloudAdapter.restore(saved);
  assert.equal(page.window.chiliCloudAdapter.capture().results[0].mixed, true);
  assert.match(page.element('resultList').innerHTML, /混合／待確認/);
  delete saved.reference.confirmed;
  await assert.rejects(page.window.chiliCloudAdapter.restore(saved), /尚未確認/);
});

test('marks only the selected query sample as mixed', async () => {
  const page = createPage();
  await loadReference(page);
  const rows = [['波長', 'Q1', 'Q2'],
    ...Array.from({ length: 61 }, (_, index) => [600 + index, 0.2, 0.6])];
  page.element('queryFile').files = [workbookFile([['待測', rows]])];
  await page.event('queryFile', 'change');
  page.element('queryMode').value = 'absorbance';
  page.element('queryCorrection').value = 'white';
  await page.event('classify', 'click');
  await page.event('resultList', 'change', { dataset: { mixedIndex: '1' }, checked: true });
  const results = page.window.chiliCloudAdapter.capture().results;
  assert.equal(results[0].mixed, false);
  assert.equal(results[1].mixed, true);
});
