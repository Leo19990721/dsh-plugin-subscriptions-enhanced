import test from 'node:test';
import assert from 'node:assert/strict';
import * as visibility from '../src/models-settings-ui.js';

const { enhancedSavedModelIds, enhancedModelIsVisible, editEnhancedModelVisibility, setEnhancedAutomaticModels, setEnhancedModelSelection, createEnhancedModelCatalogReader } = visibility;

const preferences = {
  modelDisplayNames: { 'named-offline': 'Named' },
  subagentSpeeds: { 'speed-offline': 'ultrafast' },
  contextWindows: { 'kept': 128000 },
  tools: { web_search: false },
  accounts: { fixture: { independentEntry: false, poolModels: [] } },
};

const roundTrip = value => JSON.parse(JSON.stringify(value));

test('editing one automatic checkbox persists only an exclusion and does not block newly discovered models', () => {
  const initial = { ...preferences, hiddenModels: ['offline'] };
  assert.equal(enhancedModelIsVisible(initial, 'kept'), true);
  assert.equal(enhancedModelIsVisible(initial, 'offline'), false);
  const saved = roundTrip(editEnhancedModelVisibility(initial, 'kept', false));
  assert.deepEqual(saved, { ...preferences, hiddenModels: ['offline', 'kept'] });
  assert.equal(enhancedModelIsVisible(saved, 'kept'), false);
  assert.equal(enhancedModelIsVisible(saved, 'newly-found'), true);
  const restored = editEnhancedModelVisibility(editEnhancedModelVisibility(saved, 'kept', true), 'offline', true);
  assert.deepEqual(restored, preferences);
  assert.deepEqual(initial.hiddenModels, ['offline']);
});

test('manual selections, including an intentionally empty list, do not start following discovery', () => {
  const initial = { ...preferences, visibleModels: ['kept', 'offline'] };
  const saved = roundTrip(editEnhancedModelVisibility(initial, 'kept', false));
  assert.deepEqual(saved, { ...preferences, visibleModels: ['offline'] });
  assert.equal(enhancedModelIsVisible(saved, 'offline'), true);
  assert.equal(enhancedModelIsVisible(saved, 'newly-found'), false);
  const empty = roundTrip(editEnhancedModelVisibility(saved, 'offline', false));
  assert.deepEqual(empty, { ...preferences, visibleModels: [] });
  assert.equal(enhancedModelIsVisible(empty, 'kept'), false);
  assert.deepEqual(setEnhancedModelSelection(saved, ['kept'], false), empty);
  assert.deepEqual(setEnhancedModelSelection(saved, ['kept'], true), { ...preferences, visibleModels: ['offline', 'kept'] });
});

test('saved exclusions and positive selections remain addressable when upstream omits models', () => {
  const loaded = { ...preferences, visibleModels: ['offline'], hiddenModels: ['excluded-offline'] };
  const edited = editEnhancedModelVisibility(loaded, 'excluded-offline', true);
  assert.deepEqual(enhancedSavedModelIds(loaded), ['offline', 'excluded-offline', 'named-offline', 'speed-offline']);
  assert.deepEqual(enhancedSavedModelIds(edited), ['offline', 'excluded-offline', 'named-offline', 'speed-offline']);
  const automatic = { hiddenModels: ['excluded-offline'] };
  const reset = editEnhancedModelVisibility(automatic, 'excluded-offline', true);
  assert.deepEqual(enhancedSavedModelIds(automatic, reset), ['excluded-offline'], 'the just-edited row stays visible until the dialog closes');
  assert.deepEqual(enhancedSavedModelIds(reset), []);
});

test('explicit mode switches preserve choices for current and saved IDs, including mixed legacy settings', () => {
  const initial = { ...preferences, hiddenModels: ['excluded', 'excluded-offline'] };
  const known = ['kept', 'excluded'];
  const savedIds = enhancedSavedModelIds(initial);
  const manual = setEnhancedAutomaticModels(initial, false, known, savedIds);
  assert.deepEqual(manual, { ...initial, visibleModels: ['kept', 'named-offline', 'speed-offline'] });
  const mixed = { ...manual, visibleModels: [...manual.visibleModels, 'excluded', 'selected-offline'] };
  assert.equal(enhancedModelIsVisible(mixed, 'excluded'), false, 'the host gives exclusions priority even over a saved allowlist');
  const edited = editEnhancedModelVisibility(mixed, 'excluded', true);
  assert.deepEqual(edited, { ...mixed, hiddenModels: ['excluded-offline'] });
  const withoutKept = editEnhancedModelVisibility(edited, 'kept', false);
  const automatic = setEnhancedAutomaticModels(withoutKept, true, known, enhancedSavedModelIds(withoutKept));
  assert.deepEqual(automatic, { ...preferences, hiddenModels: ['excluded-offline', 'kept'] });
  assert.equal(enhancedModelIsVisible(automatic, 'selected-offline'), true);
  assert.equal(enhancedModelIsVisible(automatic, 'newly-found'), true);
  assert.deepEqual(setEnhancedAutomaticModels({ visibleModels: [] }, true, known, []), { hiddenModels: known });
});

test('automatic bulk actions do not switch modes or rewrite exclusions for missing models or filtered rows', () => {
  const current = { ...preferences, hiddenModels: ['excluded-offline', 'excluded'] };
  const discovered = ['kept', 'excluded'];
  const none = setEnhancedModelSelection(current, discovered, false);
  assert.deepEqual(none, { ...preferences, hiddenModels: ['excluded-offline', 'excluded', 'kept'] });
  assert.equal(enhancedModelIsVisible(none, 'newly-found'), true);
  const all = setEnhancedModelSelection(none, discovered, true);
  assert.deepEqual(all, { ...preferences, hiddenModels: ['excluded-offline'] });
});

function catalogHarness() {
  const pending = [], values = [], busy = [], errors = [];
  let saving = false;
  const reader = createEnhancedModelCatalogReader({
    read: force => new Promise((resolve, reject) => pending.push({ force, resolve, reject })),
    apply: data => values.push(data), setBusy: value => busy.push(value), setError: value => errors.push(value),
    isSaving: () => saving,
  });
  return { reader, pending, values, busy, errors, saving: value => { saving = value; } };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('catalog notifications coalesce and allow only one in-flight ordinary read plus a trailing invalidation', async () => {
  const { reader, pending, values, busy, errors } = catalogHarness();
  reader.load(); await settle();
  assert.equal(pending[0].force, false);
  reader.notify(); reader.notify(); await settle();
  assert.equal(pending.length, 1);
  pending[0].resolve(['old']); await settle();
  assert.equal(pending.length, 2);
  assert.equal(pending[1].force, false);
  pending[1].resolve(['new']); await settle();
  assert.deepEqual(values, [['old'], ['new']]);
  assert.deepEqual(busy, [true, false], 'pushed reads do not disable controls');
  assert.deepEqual(errors, ['']);
  assert.equal(pending.length, 2);
});

test('dirty drafts, saves, and unmounts suppress both new and already pending catalog updates', async () => {
  for (const stop of ['dirty', 'saving', 'dispose']) {
    const fixture = catalogHarness();
    const { reader, pending, values } = fixture;
    reader.notify(); await settle();
    if (stop === 'dirty') reader.markDirty();
    if (stop === 'saving') fixture.saving(true);
    if (stop === 'dispose') reader.dispose();
    reader.notify(); pending[0].resolve(['would overwrite']); await settle();
    assert.equal(pending.length, 1, stop);
    assert.deepEqual(values, [], stop);
  }
});

test('manual refresh runs after a pending ordinary read and a stale ordinary reply cannot dismiss its error', async () => {
  const { reader, pending, values, busy, errors } = catalogHarness();
  reader.notify(); await settle();
  reader.load(true); await settle();
  assert.equal(pending.length, 1);
  pending[0].resolve(['old']); await settle();
  assert.equal(pending[1].force, true);
  pending[1].reject(new Error('explicit refresh failed')); await settle();
  reader.notify(); await settle();
  assert.equal(pending[2].force, false);
  pending[2].resolve(['still cached']); await settle();
  assert.deepEqual(values, [['still cached']], 'the earlier read was overtaken by the explicit request');
  assert.deepEqual(errors, ['', 'explicit refresh failed']);
  assert.deepEqual(busy, [true, false]);
});
