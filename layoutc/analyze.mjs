// 三项静态分析，反例都给出可观察的逻辑下标：
// 1. 尾块消除：复合变换后归约 sum(轴) 的求和项是否仍落入填充槽。
// 2. 视图合并：两个看起来连续的切片视图能否合成单一仿射视图。
// 3. 广播写别名：广播（零跨步）轴上哪两次写入指向同一物理槽。
import { cartesian } from './model.mjs';

const fmt = obj => JSON.stringify(obj);

export function analyzeTailBlock(model, chain) {
  const artifact = model.evaluateChain(chain.ops, `变换链 ${chain.id}`);
  const base = { chain: chain.id, artifact: artifact.name ?? artifact.kind };
  const reduce = model.reduce;
  if (!reduce) return { ...base, status: 'no-reduce', reason: '源声明没有 reduce' };
  const axis = reduce.axis;
  const onAxis = artifact.axes.some(a => a.base === axis || a.group === axis);
  if (!onAxis) return { ...base, status: 'not-applicable', reason: `产物上没有轴 “${axis}”` };

  const entries = model.entriesOf(artifact);
  const buffer = model.bufferFor(artifact);
  const others = model.canonicalOrder.filter(b => b !== axis);
  const groups = new Map();
  for (const e of entries) {
    const key = JSON.stringify(others.map(b => e.pseudo[b]));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  for (const [key, terms] of groups) {
    const pads = terms.filter(t => t.pad);
    if (!pads.length) continue;
    const naive = terms.reduce((s, t) => s + buffer[t.offset], 0);
    const correct = terms.filter(t => !t.pad).reduce((s, t) => s + buffer[t.offset], 0);
    const output = Object.fromEntries(others.map((b, i) => [b, JSON.parse(key)[i]]));
    return {
      ...base,
      status: 'mask-required',
      reason: `复合变换不能消除尾块：归约 sum(${axis}) 的求和项落入 ${pads.length} 个填充槽`,
      counterexample: {
        output,
        padSlots: pads.map(p => ({ coordinate: p.axisCoord, offset: p.offset, value: buffer[p.offset] })),
        naiveSum: naive,
        correctSum: correct,
        message: `可观察的逻辑下标 ${fmt(output)}：朴素求和 ${naive} ≠ 有效求和 ${correct}`,
      },
    };
  }
  return {
    ...base,
    status: 'eliminated',
    reason: `复合变换后 sum(${axis}) 的求和项不经过任何填充槽，尾块可消除，可按形状重命名编译`,
  };
}

// 发现同一轴上相邻的切片视图对（前者的止 == 后者的起）。
export function discoverMergePairs(model) {
  const slices = [];
  for (const [name, steps] of model.views) {
    const ops = steps.map(s => s.op ?? model.program.transforms.get(s.ref));
    if (ops.length !== 1 || ops[0]?.kind !== 'slice') continue;
    slices.push({ name, ...ops[0] });
  }
  const pairs = [];
  for (const a of slices) for (const b of slices) if (a.axis === b.axis && a.hi === b.lo) pairs.push([a.name, b.name]);
  return pairs;
}

export function analyzeViewMerge(model, layoutName, viewAName, viewBName) {
  const layout = model.layouts.get(layoutName);
  const base = { layout: layoutName, views: [viewAName, viewBName] };
  let mA;
  let mB;
  try {
    mA = model.applyView(layout, viewAName);
  } catch (e) {
    return { ...base, mergeable: false, reason: `视图 ${viewAName} 不适用于布局 ${layoutName}：${e.message}` };
  }
  try {
    mB = model.applyView(layout, viewBName);
  } catch (e) {
    return { ...base, mergeable: false, reason: `视图 ${viewBName} 不适用于布局 ${layoutName}：${e.message}` };
  }
  const sliceOf = name => {
    for (const s of model.views.get(name)) {
      const op = s.op ?? model.program.transforms.get(s.ref);
      if (op.kind === 'slice') return op;
    }
    return null;
  };
  const sA = sliceOf(viewAName);
  const sB = sliceOf(viewBName);
  if (!sA || !sB || sA.axis !== sB.axis) return { ...base, mergeable: false, reason: '两个视图不是同一轴上的切片' };
  if (sA.hi !== sB.lo) {
    return { ...base, mergeable: false, reason: `两个视图在轴 “${sA.axis}” 上不相邻（[${sA.lo},${sA.hi}) 与 [${sB.lo},${sB.hi})）` };
  }
  const othersA = mA.axes.filter(a => a.name !== sA.axis);
  const othersB = mB.axes.filter(a => a.name !== sA.axis);
  const othersSame = othersA.length === othersB.length
    && othersA.every((a, i) => a.name === othersB[i].name && a.extent === othersB[i].extent && a.stride === othersB[i].stride);
  if (!othersSame) return { ...base, mergeable: false, reason: '两个视图在非切片轴上的跨步不一致' };

  const axA = mA.axes.find(a => a.name === sA.axis);
  const axB = mB.axes.find(a => a.name === sB.axis);
  for (const combo of cartesian(othersA.map(a => a.extent))) {
    let rest = 0;
    othersA.forEach((a, i) => { rest += combo[i] * a.stride; });
    let prev = null;
    let strideC = null;
    for (let c = sA.lo; c < sB.hi; c++) {
      const inA = c < sA.hi;
      const m = inA ? mA : mB;
      const ax = inA ? axA : axB;
      const off = m.offset + rest + (c - (ax.logicalOffset ?? 0)) * ax.stride;
      if (prev !== null) {
        const d = off - prev;
        if (strideC === null) strideC = d;
        else if (d !== strideC) {
          const logical = {};
          othersA.forEach((a, i) => { logical[a.base ?? a.name] = (a.logicalOffset ?? 0) + combo[i]; });
          logical[sA.axis] = c;
          return {
            ...base,
            mergeable: false,
            reason: '合并后不再是单一仿射视图',
            counterexample: {
              logical,
              expectedOffset: prev + strideC,
              actualOffset: off,
              message: `可观察的逻辑下标 ${fmt(logical)}：物理偏移 ${prev} → ${off}，打破了步长 ${strideC} 的连续性`,
            },
          };
        }
      }
      prev = off;
    }
  }
  return { ...base, mergeable: true, merged: { axis: sA.axis, lo: sA.lo, hi: sB.hi }, reason: `可合并为 slice(${sA.axis},${sA.lo},${sB.hi})` };
}

export function analyzeBroadcastAlias(model, chain) {
  const artifact = model.evaluateChain(chain.ops, `变换链 ${chain.id}`);
  const base = { chain: chain.id };
  const bAxes = artifact.axes.filter(a => a.stride === 0);
  if (!bAxes.length) return { ...base, aliasing: false, reason: '链中没有广播（零跨步）轴' };
  const entries = model.entriesOf(artifact);
  const distinct = new Set(entries.map(e => e.offset));
  const seen = new Map();
  for (const e of entries) {
    if (e.pad) continue;
    if (seen.has(e.offset)) {
      const first = seen.get(e.offset);
      return {
        ...base,
        aliasing: true,
        writes: artifact.writes,
        viewCoords: entries.length,
        distinctAddresses: distinct.size,
        counterexample: {
          axis: bAxes[0].name,
          physicalOffset: e.offset,
          first: first.viewCoord ?? first.axisCoord,
          aliased: e.viewCoord ?? e.axisCoord,
          message: `广播轴 “${bAxes[0].name}” 上，${fmt(e.viewCoord ?? e.axisCoord)} 与 ${fmt(first.viewCoord ?? first.axisCoord)} 指向同一物理槽 ${e.offset}；${artifact.writes ? '两次写入后写覆盖先写' : '读取将观察到同一值'}`,
        },
      };
    }
    seen.set(e.offset, e);
  }
  return { ...base, aliasing: false, reason: '未发现冲突' };
}

export function runAnalyses(model, records) {
  const tailBlock = records.chains.map(c => analyzeTailBlock(model, c));
  const aliasing = records.chains.map(c => analyzeBroadcastAlias(model, c));
  const merges = [];
  for (const [vA, vB] of discoverMergePairs(model)) {
    for (const layoutName of model.layouts.keys()) merges.push(analyzeViewMerge(model, layoutName, vA, vB));
  }
  return { tailBlock, merges, aliasing };
}
