import test from 'node:test';
import assert from 'node:assert/strict';
import { readInput } from './input.mjs';

test("尾轴不是整块，两个真实产物覆盖因布局而异。", async () => {
  const { records } = await readInput();
  assert.notEqual(records.logicalShape.at(-1)%records.tailFloor.block,0);
  assert.notEqual(records.readback[0].layout,records.readback[1].layout);
  assert.equal(records.values.length,records.logicalShape.reduce((p,d)=>p*d,1));
});
