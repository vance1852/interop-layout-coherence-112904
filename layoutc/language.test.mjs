// 源语言与布局模型：解析、作用域、维度约束、物理槽与逻辑坐标互查。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseProgram } from './parse.mjs';
import { buildModel } from './model.mjs';
import { readInput } from '../input.mjs';

const { source, records } = await readInput('fixtures');
const program = parseProgram(source.toString('utf8'));
const model = buildModel(program, records);

test('源声明解析出轴、具名变换、布局、视图与归约', () => {
  assert.deepEqual([...program.axes.entries()], [['sample', 2], ['channel', 5], ['x', 3]]);
  assert.deepEqual([...program.transforms.keys()].sort(), ['broadcast-sample', 'slice-tail', 'split4', 'transpose', 'write-view']);
  assert.deepEqual([...program.layouts.keys()], ['plain', 'block']);
  assert.deepEqual([...program.views.keys()], ['head', 'tail', 'replay']);
  assert.deepEqual(program.reduce, { axis: 'channel', excludesPadding: true });
});

test('作用域：未声明的变换引用被拒绝', () => {
  assert.throws(() => parseProgram('axes a=2\nlayout l = [a]\nview v = missing-op'), /未声明的变换 “missing-op”/);
});

test('作用域：同名轴重复声明被拒绝', () => {
  assert.throws(() => parseProgram('axes a=2, a=3'), /重复声明/);
});

test('作用域：转置必须恰好重排当前轴，且能定位派生轴', () => {
  const ok = parseProgram('axes a=2, b=5\nlayout base = [a,b]\ntransform s = split(b,4,pad=-1)\ntransform t = order(a,b.outer,b.inner)\nlayout l = s |> t');
  assert.ok(ok.layouts.has('l'));
  assert.throws(() => buildModel(parseProgram('axes a=2, b=3\nlayout base = [a,b]\ntransform t = order(a)\nlayout bad = t')), /转置需要恰好 2 个轴/);
  assert.throws(() => buildModel(parseProgram('axes a=2, b=3\nlayout base = [a,b]\ntransform t = order(a, b.inner)\nlayout bad = t')), /找不到轴 “b.inner”/);
  assert.throws(() => buildModel(parseProgram('axes a=2, b=3\nlayout base = [a,b]\ntransform t = order(a, a)\nlayout bad = t')), /同名轴 “a” 被重复定位/);
});

test('维度约束：不整除的拆轴必须声明填充值', () => {
  assert.throws(
    () => buildModel(parseProgram('axes a=2, b=5\nlayout base = [a,b]\ntransform s = split(b,4)\nlayout l = s')),
    /不整除块宽.*需要 pad 值/,
  );
});

test('维度约束：切片不得越界，reduce 轴必须在作用域内', () => {
  assert.throws(() => parseProgram('axes a=2\nlayout l = [a]\nreduce sum(b) excludes padding'), /不在作用域内/);
  const m = buildModel(parseProgram('axes a=2, b=5\nlayout l = [a,b]\nview v = slice(b,4,9)'));
  assert.throws(() => m.applyView(m.layouts.get('l'), 'v'), /超出轴 “b”/);
});

test('block 布局：颜色块在尾维，物理 48 槽，18 槽填充', () => {
  const block = model.layouts.get('block');
  assert.deepEqual(block.axes.map(a => a.name), ['sample', 'channel.outer', 'x', 'channel.inner']);
  assert.deepEqual(block.axes.map(a => a.stride), [24, 12, 4, 1]);
  assert.equal(block.physicalSize, 48);
  const entries = model.entriesOf(block);
  assert.equal(entries.filter(e => e.pad).length, 18);
  assert.equal(entries.filter(e => !e.pad).length, 30);
});

test('逻辑坐标与物理偏移互查', () => {
  const block = model.layouts.get('block');
  const at = off => model.entriesOf(block).find(e => e.offset === off);
  assert.deepEqual(at(0).logical, { sample: 0, x: 0, channel: 0 });
  assert.deepEqual(at(12).logical, { sample: 0, x: 0, channel: 4 });
  assert.equal(at(13).pad, true);
  assert.equal(at(23).pad, true);
  assert.deepEqual(at(23).pseudo, { sample: 0, x: 2, channel: 7 });
});

test('物化缓冲：真实槽取特征值，填充槽取填充值', () => {
  const block = model.layouts.get('block');
  const buf = model.bufferFor(block);
  assert.deepEqual(buf.slice(0, 4), [0, 1, 2, 3]);
  assert.deepEqual(buf.slice(12, 16), [4, -99, -99, -99]);
  assert.equal(buf.length, 48);
  assert.deepEqual(model.bufferFor(model.layouts.get('plain')), records.values);
});

test('变换链求值：链 c 产物归并到已声明的 block 布局', () => {
  const art = model.evaluateChain(['split4', 'transpose']);
  assert.equal(art.kind, 'layout');
  assert.equal(art.name, 'block');
});

test('链 a 产物是 block 上的切片视图', () => {
  const art = model.evaluateChain(['split4', 'transpose', 'slice-tail']);
  assert.equal(art.kind, 'view');
  assert.equal(art.sourceLayout, 'block');
  assert.equal(art.offset, 12);
  const entries = model.entriesOf(art);
  assert.deepEqual(entries.map(e => e.offset), [12, 16, 20, 36, 40, 44]);
  assert.deepEqual(entries[0].logical, { sample: 0, x: 0, channel: 4 });
});

test('广播视图零跨步，写入标记保留', () => {
  const art = model.evaluateChain(['broadcast-sample', 'write-view']);
  assert.equal(art.kind, 'view');
  assert.equal(art.writes, true);
  const sample = art.axes.find(a => a.name === 'sample');
  assert.equal(sample.extent, 4);
  assert.equal(sample.stride, 0);
  const entries = model.entriesOf(art);
  assert.equal(entries.length, 60);
  assert.equal(new Set(entries.map(e => e.offset)).size, 15);
});
