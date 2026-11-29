// 三项分析与端点编译：尾块消除、视图合并、广播写别名、保留或搬移。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProgram } from './parse.mjs';
import { buildModel } from './model.mjs';
import { analyzeBroadcastAlias, analyzeTailBlock, analyzeViewMerge, discoverMergePairs, runAnalyses } from './analyze.mjs';
import { planAll, planMap } from './plan.mjs';
import { readInput } from '../input.mjs';

const { source, records } = await readInput('fixtures');
const model = buildModel(parseProgram(source.toString('utf8')), records);
const chain = id => records.chains.find(c => c.id === id);

test('尾块消除：链 a 的切片使填充不可达', () => {
  const r = analyzeTailBlock(model, chain('a'));
  assert.equal(r.status, 'eliminated');
});

test('尾块反例：链 c 的归约落入填充槽，给出可观察的逻辑下标', () => {
  const r = analyzeTailBlock(model, chain('c'));
  assert.equal(r.status, 'mask-required');
  assert.deepEqual(r.counterexample.output, { sample: 0, x: 0 });
  assert.deepEqual(r.counterexample.padSlots.map(p => p.offset), [13, 14, 15]);
  assert.deepEqual(r.counterexample.padSlots.map(p => p.value), [-99, -99, -99]);
  assert.equal(r.counterexample.naiveSum, -287);
  assert.equal(r.counterexample.correctSum, 10);
});

test('视图合并：发现相邻切片对，plain 上可合并', () => {
  assert.deepEqual(discoverMergePairs(model), [['head', 'tail']]);
  const r = analyzeViewMerge(model, 'plain', 'head', 'tail');
  assert.equal(r.mergeable, true);
  assert.deepEqual(r.merged, { axis: 'channel', lo: 0, hi: 5 });
});

test('视图合并反例：block 上在 channel=4 处断裂', () => {
  const r = analyzeViewMerge(model, 'block', 'head', 'tail');
  assert.equal(r.mergeable, false);
  assert.deepEqual(r.counterexample.logical, { sample: 0, x: 0, channel: 4 });
  assert.equal(r.counterexample.expectedOffset, 4);
  assert.equal(r.counterexample.actualOffset, 12);
});

test('广播写别名反例：两次写入指向同一物理槽', () => {
  const r = analyzeBroadcastAlias(model, chain('b'));
  assert.equal(r.aliasing, true);
  assert.equal(r.writes, true);
  assert.equal(r.counterexample.physicalOffset, 0);
  assert.deepEqual(r.counterexample.first, { sample: 0, x: 0, channel: 0 });
  assert.deepEqual(r.counterexample.aliased, { sample: 1, x: 0, channel: 0 });
  assert.equal(r.viewCoords, 60);
  assert.equal(r.distinctAddresses, 15);
});

test('无广播轴的链不报别名', () => {
  assert.equal(analyzeBroadcastAlias(model, chain('a')).aliasing, false);
});

test('汇总分析覆盖全部链与布局', () => {
  const all = runAnalyses(model, records);
  assert.deepEqual(all.tailBlock.map(t => t.status), ['eliminated', 'eliminated', 'mask-required']);
  assert.equal(all.merges.length, 2);
  assert.equal(all.aliasing.filter(a => a.aliasing).length, 1);
});

const plans = planAll(model, records);

test('block 在 vector 上保留 block4 视图，填充随格式遮蔽', () => {
  const p = plans['layout:block'].vector;
  assert.equal(p.decision, 'view');
  assert.equal(p.kind, 'block4');
  assert.equal(p.padsMasked, 18);
  assert.equal(p.samplesServed, 30);
});

test('plain 在 vector 上对齐不满足，分块搬移且复演一致', () => {
  const p = plans['layout:plain'].vector;
  assert.equal(p.decision, 'materialize');
  assert.ok(p.tiles.every(t => t.footprint <= 12));
  assert.ok(p.scratchUsed <= 12);
  assert.equal(p.samplesServed, 30);
  assert.equal(p.padsMasked, 0);
  assert.equal(p.verified, true);
});

test('两个布局在 reference 上都保留视图', () => {
  assert.equal(plans['layout:plain'].reference.decision, 'view');
  assert.equal(plans['layout:block'].reference.decision, 'view');
});

test('链 a 的切片视图在 vector 上搬移 6 槽，在 reference 上保留', () => {
  const pv = plans['chain:a'].vector;
  assert.equal(pv.decision, 'materialize');
  assert.equal(pv.samplesServed, 6);
  assert.equal(pv.verified, true);
  assert.equal(plans['chain:a'].reference.decision, 'view');
});

test('广播视图在 reference 上保留跨步视图，在 vector 上搬移', () => {
  assert.equal(plans['chain:b'].reference.decision, 'view');
  const pv = plans['chain:b'].vector;
  assert.equal(pv.decision, 'materialize');
  assert.equal(pv.samplesServed, 60);
  assert.equal(pv.verified, true);
});

test('严格端点上去填充搬移：填充槽不进入搬移序列', () => {
  const strict = { strides: ['dense'], alignment: 4, scratch: 12 };
  const p = planMap(model, model.layouts.get('block'), 'layout:block', 'strict', strict);
  assert.equal(p.decision, 'materialize');
  assert.equal(p.samplesServed, 30);
  assert.equal(p.padsMasked, 18);
  assert.equal(p.verified, true);
});
