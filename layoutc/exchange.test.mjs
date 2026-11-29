// 读回核对、生产查询与命令行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parseProgram } from './parse.mjs';
import { buildModel } from './model.mjs';
import { verifyRecords } from './verify.mjs';
import { queryChain } from './query.mjs';
import { readInput } from '../input.mjs';

const { source, records } = await readInput('fixtures');
const model = buildModel(parseProgram(source.toString('utf8')), records);
const report = verifyRecords(model, records);

test('交换资料一致性无问题', () => {
  assert.deepEqual(report.problems, []);
  assert.equal(report.currentEdition, 2);
});

test('p1 同址同义，但只是部分读回，不能充当全轴验证', () => {
  const p1 = report.readbacks[0];
  assert.equal(p1.sameAddress, true);
  assert.equal(p1.valueStatus, 'match');
  assert.equal(p1.providedValues, 8);
  assert.equal(p1.coveredSlots, 24);
  assert.equal(p1.coveredPadSlots, 9);
  assert.equal(p1.fullAxisValidation, false);
  assert.match(p1.note, /部分读回不能充当全轴验证：sample/);
  assert.equal(p1.validatedKeys.length, 5);
});

test('p2 覆盖完整但没有回读数值，同义性仅有结构保证', () => {
  const p2 = report.readbacks[1];
  assert.equal(p2.sameAddress, true);
  assert.equal(p2.valueStatus, 'absent');
  assert.equal(p2.fullAxisValidation, true);
  assert.match(p2.note, /未回读数值/);
});

test('填充证明：坐标确为填充槽且被覆盖，但值未随读回返回', () => {
  const proof = report.proofs.find(p => p.coordinate);
  assert.equal(proof.isPad, true);
  assert.equal(proof.covered, true);
  assert.equal(proof.valueReturned, false);
  assert.match(proof.status, /^missing/);
});

test('版本证明一致', () => {
  const proof = report.proofs.find(p => p.originalEdition !== undefined);
  assert.equal(proof.status, 'ok');
});

test('缺少的验证汇总：未比值坐标、未覆盖地址、未回读填充', () => {
  assert.equal(report.missing.unvalidatedValues.length, 25);
  assert.equal(report.missing.uncoveredAddresses.block.length, 15);
  assert.equal(report.missing.uncoveredAddresses.plain.length, 0);
  assert.equal(report.missing.padProofsMissing.length, 1);
  assert.equal(report.missing.editionNotes.length, 1);
});

test('篡改回读值会被发现', () => {
  const tampered = structuredClone(records);
  tampered.readback[0].physicalValues[0] = 999;
  const r = verifyRecords(model, tampered);
  assert.equal(r.readbacks[0].valueStatus, 'mismatch');
  assert.equal(r.readbacks[0].mismatches[0].expected, 999);
  assert.equal(r.readbacks[0].mismatches[0].actual, 0);
});

test('把填充槽当真实样本会被发现', () => {
  const tampered = structuredClone(records);
  tampered.readback[0].physicalValues[5] = 5;
  const r = verifyRecords(model, tampered);
  assert.equal(r.readbacks[0].valueStatus, 'mismatch');
  assert.equal(r.readbacks[0].mismatches[0].sequence, 5);
  assert.equal(r.readbacks[0].mismatches[0].actual, -99);
});

test('覆盖区越界或轴序不符即不同址', () => {
  const bad = structuredClone(records);
  bad.readback[0].covered[1] = [0, 1, 2, 4];
  assert.equal(verifyRecords(model, bad).readbacks[0].sameAddress, false);
  const swapped = structuredClone(records);
  swapped.readback[0].axes = ['x', 'channel.outer', 'sample', 'channel.inner'];
  assert.equal(verifyRecords(model, swapped).readbacks[0].sameAddress, false);
});

test('查询链 a：产物逻辑坐标、适用视图、缺少的验证', () => {
  const q = queryChain(model, records, report, 'a');
  assert.equal(q.artifact.kind, 'view');
  assert.equal(q.artifact.sourceLayout, 'block');
  assert.equal(q.logicalCoordinates.length, 6);
  const byView = Object.fromEntries(q.applicableViews.map(v => [v.view, v]));
  assert.equal(byView.tail.applicable, true);
  assert.equal(byView.replay.applicable, true);
  assert.equal(byView.head.applicable, false);
  assert.match(byView.head.reason, /超出轴 “channel”/);
  assert.equal(q.missingValidations.count, 5);
});

test('查询链 c：产物即 block，三个视图均适用', () => {
  const q = queryChain(model, records, report, 'c');
  assert.equal(q.artifact.name, 'block');
  assert.equal(q.artifact.kind, 'layout');
  assert.ok(q.applicableViews.every(v => v.applicable));
  assert.equal(q.missingValidations.padsInArtifact, 18);
});

test('查询链 b：广播产物的坐标别名可观察', () => {
  const q = queryChain(model, records, report, 'b');
  assert.equal(q.logicalCoordinates.length, 60);
  assert.equal(new Set(q.logicalCoordinates.map(e => e.offset)).size, 15);
  assert.equal(q.artifact.writes, true);
});

test('查询未知链报错', () => {
  assert.throws(() => queryChain(model, records, report, 'z'), /未知变换链 “z”/);
});

test('CLI report 输出可解析的完整报告', () => {
  const out = execFileSync(process.execPath, ['layoutc/cli.mjs', 'fixtures', 'report'], { encoding: 'utf8' });
  const r = JSON.parse(out);
  assert.ok(r.analyses && r.plans && r.verify && r.chains);
  assert.equal(r.analyses.tailBlock.find(t => t.chain === 'c').status, 'mask-required');
  assert.equal(r.plans['layout:block'].vector.decision, 'view');
  assert.equal(r.verify.readbacks[0].valueStatus, 'match');
  assert.equal(r.chains.a.missingValidations.count, 5);
});

test('CLI query 直接给出单链查询', () => {
  const out = execFileSync(process.execPath, ['layoutc/cli.mjs', 'query', 'a'], { encoding: 'utf8' });
  assert.equal(JSON.parse(out).chain, 'a');
});
