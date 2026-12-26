// The "Check" dialog: choose a WAD → problems → confirm the plan → result and comparison.
import { $, element, download, safeName } from './dom.js';
import { Viewer, linkCameras } from './viewer.js';
import { t, say, listOf } from './i18n.js';

const LEVELS = ['auto', 'ask', 'no'];

export function createRepairDialog({ ask, addToLibrary, onToggle }) {
  const dialog = $('repair');
  let skin = null;
  let answers = new Map(); // problem id -> function that reads its answer
  let result = null;
  let viewers = null;
  let busy = false;
  let clipRequest = 0;

  function status(text, isError = false) {
    $('repair-status').textContent = text;
    $('repair-status').classList.toggle('error', isError);
  }

  async function run(label, work) {
    if (busy) return;
    busy = true;
    dialog.setAttribute('aria-busy', 'true');
    status(label);
    try {
      await work();
      if ($('repair-status').textContent === label) status('');
    } catch (error) {
      console.error(error);
      status(error.message, true);
    } finally {
      busy = false;
      dialog.removeAttribute('aria-busy');
    }
  }

  function step(name) {
    for (const part of ['wad-step', 'issues', 'plan', 'result']) $(`repair-${part}`).hidden = part !== name;
    dialog.classList.toggle('wide', name === 'result');
    dialog.scrollTop = 0;
  }

  const details = (items, count) => {
    if (!items.length) return [];
    const list = element('ul', {}, ...items.map((item) => element('li', { textContent: item })));
    if (count > items.length) list.append(element('li', { textContent: t('common.more', { count: count - items.length }) }));
    return [element('details', { open: items.length <= 3 }, element('summary', { textContent: t('common.details', { count }) }), list)];
  };

  // ---- 1. Check ----

  async function check(wad) {
    const report = await ask('checkMod', { file: skin.file, wad });
    answers = new Map();
    const counts = LEVELS.map((level) => [level, report.issues.filter((issue) => issue.level === level).length]);
    $('repair-summary').textContent = report.issues.length
      ? counts.filter(([, count]) => count).map(([level, count]) => t(`check.${level}Count`, { count })).join(', ')
      : t('check.clean', { champion: report.champion });
    const issues = [...report.issues].sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level));
    $('repair-list').replaceChildren(...issues.map(issueRow));
    $('repair-notes').replaceChildren(...report.notes.map((note) => element('li', { textContent: note })));
    $('repair-notes-box').hidden = !report.notes.length;
    $('repair-review').hidden = !report.issues.some((issue) => issue.fixable);
    step('issues');
  }

  function issueRow(issue) {
    const badge = element('span', { className: `badge ${issue.level}`, textContent: t(`check.${issue.level}`) });
    const row = element('li', { className: 'issue' });
    row.dataset.level = issue.level;
    const heading = element('strong', { textContent: issue.title });
    const extra = [];
    if (!issue.fixable) row.append(element('div', { className: 'issue-head' }, heading, badge));
    else if (issue.input?.type === 'choice') {
      const select = element('select', {}, new Option(t('check.leave'), ''), ...issue.input.options.map(({ value, label }) => new Option(label, value)));
      select.setAttribute('aria-label', issue.title);
      answers.set(issue.id, () => select.value || undefined);
      row.append(element('div', { className: 'issue-head' }, heading, badge));
      extra.push(select);
    } else if (issue.input?.type === 'info') {
      const inputs = issue.input.fields.map((name) => {
        const input = element('input', { name, maxLength: 200 });
        extra.push(element('label', { className: 'field' }, t({ Name: 'pack.name', Author: 'pack.author', Version: 'check.versionField' }[name]), input));
        return input;
      });
      answers.set(issue.id, () => (inputs.some((input) => input.value.trim())
        ? Object.fromEntries(inputs.map((input) => [input.name, input.value.trim()])) : undefined));
      row.append(element('div', { className: 'issue-head' }, heading, badge));
    } else {
      const box = element('input', { type: 'checkbox', checked: issue.level === 'auto' });
      answers.set(issue.id, () => box.checked || undefined);
      row.append(element('div', { className: 'issue-head' }, element('label', {}, box, heading), badge));
    }
    row.append(element('p', { textContent: issue.reason }), ...extra, ...details(issue.items, issue.count));
    return row;
  }

  // ---- 2. Confirmation ----

  async function review() {
    const chosen = Object.fromEntries([...answers].map(([id, read]) => [id, read()]).filter(([, answer]) => answer !== undefined));
    const lines = await ask('planRepair', { answers: chosen });
    $('repair-plan-list').replaceChildren(...lines.map((line) => element('li', { className: 'issue' },
      element('strong', { textContent: line.title }), ...details(line.items, line.count))));
    step('plan');
  }

  // ---- 3. Result ----

  async function apply() {
    result = await ask('applyRepair');
    const name = `${safeName(result.name || skin.name || skin.fileName.replace(/\.[^.]+$/, ''))}-${t('check.suffix')}.${result.format}`;
    result.file = new File([result.blob], name);
    $('repair-file').textContent = name;
    const flaws = [
      result.dropped && t('check.dropped', { count: result.dropped }),
      result.remaining.some((issue) => issue.level === 'no') && t('check.remains'),
    ].filter(Boolean);
    $('repair-verdict').textContent = flaws.length ? t('check.readyBut', { flaws: listOf(flaws) }) : t('check.ready');
    $('repair-note').textContent = [
      result.note,
      t('check.note'),
    ].filter(Boolean).join(' ');
    $('repair-remaining-title').textContent = t(result.remaining.length ? 'check.remaining' : 'check.noneRemaining');
    $('repair-remaining').replaceChildren(...result.remaining.map((issue) => element('li', {},
      element('span', { className: `badge ${issue.level}`, textContent: t(`check.${issue.level}`) }), ` ${issue.title}`)));
    step('result');
    await prepareComparison();
  }

  async function prepareComparison() {
    if (!viewers) {
      viewers = { old: new Viewer($('compare-old')), fresh: new Viewer($('compare-new')) };
      viewers.link = linkCameras(viewers.old, viewers.fresh);
    }
    const skins = await ask('compareSkins');
    const changed = skins.filter((item) => item.changed);
    $('compare-skin').replaceChildren(...(changed.length ? changed : skins).map((item) => new Option(`${item.number}. ${item.label || t('common.skin')}`, item.number)));
    await compare();
  }

  async function compare() {
    const number = $('compare-skin').value === '' ? null : Number($('compare-skin').value);
    const clips = new Map();
    for (const which of ['old', 'fresh']) {
      const viewer = viewers[which];
      const message = $(which === 'old' ? 'compare-old-text' : 'compare-new-text');
      viewer.clear();
      message.textContent = '';
      try {
        const loaded = await ask('compareSkin', { which, number });
        if (loaded.missingModel) {
          message.textContent = t('check.noModel');
          continue;
        }
        viewer.show(loaded);
        message.textContent = say(loaded.warning);
        for (const clip of loaded.clips) clips.set(clip.id, clip.name);
      } catch (error) {
        message.textContent = t('check.failed', { error: error.message });
      }
    }
    viewers.link.align(viewers.old.parts.length ? viewers.old : viewers.fresh);
    $('compare-clip').replaceChildren(new Option(t('common.noAnimation'), ''), ...[...clips].map(([id, name]) => new Option(name, id)));
    $('compare-clip').value = [...clips].find(([, name]) => /^idle(?!_?in)/i.test(name))?.[0] ?? '';
    await playClip();
  }

  async function playClip() {
    const request = ++clipRequest;
    const clip = $('compare-clip').value;
    const load = (which) => (clip ? ask('compareClip', { which, clip }).catch(() => null) : null);
    const [old, fresh] = await Promise.all([load('old'), load('fresh')]);
    if (request !== clipRequest) return;
    viewers.old.play(old);
    viewers.fresh.play(fresh);
  }

  $('repair-wad').onchange = () => {
    const [file] = $('repair-wad').files;
    $('repair-wad').value = '';
    if (file) run(t('check.checking'), () => check(file));
  };
  $('repair-review').onclick = () => run(t('check.planning'), review);
  $('repair-back').onclick = () => { status(''); step('issues'); };
  $('repair-apply').onclick = () => run(t('check.repairing'), apply);
  $('repair-download').onclick = () => download(result.blob, result.file.name);
  $('repair-add').onclick = () => run(t('check.adding'), async () => {
    await addToLibrary(result.file);
    status(t('check.added'));
  });
  $('compare-skin').onchange = () => run(t('common.loadingModel'), compare);
  $('compare-clip').onchange = playClip;
  $('repair-close').onclick = () => dialog.close();
  dialog.onclose = () => {
    viewers?.old.clear();
    viewers?.fresh.clear();
    result = null;
    ask('closeRepair');
    onToggle(false);
  };
  dialog.oncancel = (event) => { if (busy) event.preventDefault(); };

  return {
    /** @param unsaved whether the open skin has changes that are not saved */
    open(target, unsaved) {
      if (busy) return;
      skin = target;
      $('repair-title').textContent = t('check.title', { name: skin.name || skin.fileName });
      $('repair-unsaved').hidden = !unsaved;
      $('repair-wad-text').textContent = t('check.chooseWad', { champion: listOf(skin.champions, 'disjunction') || t('stage.champion') });
      status('');
      step('wad-step');
      dialog.showModal();
      onToggle(true);
      run(t('check.preparing'), async () => {
        const wad = await ask('currentBase', { champions: skin.champions });
        if (wad) await check(wad);
      });
    },
    get isOpen() { return dialog.open; },
  };
}
