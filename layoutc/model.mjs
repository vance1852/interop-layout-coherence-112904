// 布局模型：把源声明求值为地址映射（实体布局或视图），并给出物理槽与逻辑坐标的互查。
// 地址映射 = { kind, name, axes:[{name,extent,stride,base,role?,group?,block?,pad?,logicalOffset?,broadcast?}],
//             offset, physicalSize, sourceLayout, padValue, writes }
// 实体布局物化新缓冲（行优先密排，含填充槽）；视图只记录偏移与跨步，不物化。

export class ScopeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScopeError';
  }
}

const MAX_SLOTS = 1_000_000;

export function cartesian(extents) {
  let out = [[]];
  for (const e of extents) {
    const next = [];
    for (const p of out) for (let i = 0; i < e; i++) next.push([...p, i]);
    out = next;
  }
  return out;
}

export function buildModel(program, records = null) {
  const baseAxes = program.axes;
  const layouts = new Map();
  const buffers = new Map();
  let unnamed = 0;

  const axisNode = name => {
    const extent = baseAxes.get(name);
    if (extent === undefined) throw new ScopeError(`作用域内找不到轴 “${name}”（已声明：${[...baseAxes.keys()].join(', ')}）`);
    return { name, extent, base: name };
  };

  function dense(name, axes, padValue) {
    let stride = 1;
    const out = axes.slice();
    for (let i = out.length - 1; i >= 0; i--) {
      out[i] = { ...out[i], stride };
      stride *= out[i].extent;
    }
    if (stride > MAX_SLOTS) throw new ScopeError(`布局 “${name ?? '(未命名)'}” 物理槽数 ${stride} 超出演示核对上限`);
    return { kind: 'layout', name, axes: out, offset: 0, physicalSize: stride, sourceLayout: name, padValue, writes: false };
  }

  // 规范布局：轴表形式的第一个布局，其轴序即 records.logicalShape/values 的顺序。
  let canonical = null;
  for (const [name, spec] of program.layouts) {
    if (spec.kind !== 'list') continue;
    const map = dense(name, spec.axes.map(axisNode), undefined);
    layouts.set(name, map);
    if (!canonical) canonical = map;
  }
  if (!canonical) {
    canonical = dense('(canonical)', [...baseAxes.keys()].map(axisNode), undefined);
    layouts.set(canonical.name, canonical);
  }

  const canonicalOrder = canonical.axes.map(a => a.base);
  const canonicalStride = {};
  for (const a of canonical.axes) canonicalStride[a.base] = a.stride;
  const rank = new Map(canonicalOrder.map((n, i) => [n, i]));

  if (records) {
    const want = canonical.axes.map(a => a.extent);
    if (JSON.stringify(records.logicalShape) !== JSON.stringify(want)) {
      throw new ScopeError(`records.logicalShape ${JSON.stringify(records.logicalShape)} 与规范布局维度 ${JSON.stringify(want)} 不符`);
    }
    const total = want.reduce((p, d) => p * d, 1);
    if (records.values.length !== total) throw new ScopeError(`records.values 长度 ${records.values.length} 与逻辑槽数 ${total} 不符`);
  }

  function orderViewAxes(axes) {
    if (axes.some(a => a.role)) return axes; // 含派生轴时保持原相对顺序
    return [...axes].sort((p, q) => (rank.get(p.base) ?? 0) - (rank.get(q.base) ?? 0));
  }

  function applySplit(map, op) {
    if (map.kind !== 'layout') throw new ScopeError(`拆轴 ${op.axis} 需要实体布局，不能作用于视图 “${map.name}”`);
    const idx = map.axes.findIndex(a => a.name === op.axis);
    if (idx < 0) throw new ScopeError(`拆轴：当前作用域（${map.axes.map(a => a.name).join(', ')}）内找不到轴 “${op.axis}”`);
    const axis = map.axes[idx];
    if (axis.role) throw new ScopeError(`轴 “${op.axis}” 已是派生轴，不能再次拆分`);
    if (!(op.block >= 1)) throw new ScopeError(`拆轴 ${op.axis} 的块宽必须为正整数`);
    const outer = Math.ceil(axis.extent / op.block);
    const valid = Array.from({ length: outer }, (_, o) => Math.min(op.block, axis.extent - o * op.block));
    const needsPad = valid.some(v => v < op.block);
    if (needsPad && op.pad === undefined) {
      throw new ScopeError(`拆轴 ${op.axis}@${op.block}：${axis.extent} 不整除块宽，尾部 ${outer * op.block - axis.extent} 槽需要 pad 值`);
    }
    const group = op.axis;
    const outerNode = { name: `${op.axis}.outer`, extent: outer, base: axis.base, role: 'outer', group, block: op.block };
    const innerNode = { name: `${op.axis}.inner`, extent: op.block, base: axis.base, role: 'inner', group, block: op.block };
    if (needsPad) innerNode.pad = { valid, value: op.pad };
    const axes = [...map.axes.slice(0, idx), outerNode, innerNode, ...map.axes.slice(idx + 1)];
    return dense(null, axes, needsPad ? op.pad : map.padValue);
  }

  function applyOrder(map, op) {
    if (op.axes.length !== map.axes.length) {
      throw new ScopeError(`转置需要恰好 ${map.axes.length} 个轴（当前：${map.axes.map(a => a.name).join(', ')}），实得 ${op.axes.length} 个`);
    }
    const seen = new Set();
    const axes = op.axes.map(n => {
      const hit = map.axes.find(a => a.name === n);
      if (!hit) throw new ScopeError(`转置：作用域内找不到轴 “${n}”（当前：${map.axes.map(a => a.name).join(', ')}）`);
      if (seen.has(n)) throw new ScopeError(`转置：同名轴 “${n}” 被重复定位`);
      seen.add(n);
      return hit;
    });
    return dense(null, axes, map.padValue);
  }

  function applySlice(map, op) {
    if (!(op.lo < op.hi)) throw new ScopeError(`切片 [${op.lo},${op.hi}) 为空或倒置`);
    const direct = map.axes.findIndex(a => a.name === op.axis);
    if (direct >= 0) {
      const axis = map.axes[direct];
      const loBound = axis.logicalOffset ?? 0;
      const hiBound = loBound + axis.extent;
      if (op.lo < loBound || op.hi > hiBound) {
        throw new ScopeError(`切片 [${op.lo},${op.hi}) 超出轴 “${op.axis}” 在该产物上的可用范围 [${loBound},${hiBound})`);
      }
      const axes = map.axes.slice();
      axes[direct] = { ...axis, extent: op.hi - op.lo, logicalOffset: op.lo };
      return {
        ...map, kind: 'view', axes,
        offset: map.offset + (op.lo - loBound) * axis.stride,
        sourceLayout: map.kind === 'view' ? map.sourceLayout : map.name,
      };
    }
    const outer = map.axes.find(a => a.name === `${op.axis}.outer`);
    const inner = map.axes.find(a => a.name === `${op.axis}.inner`);
    if (outer && inner) {
      const block = outer.block;
      const baseExtent = inner.pad ? inner.pad.valid.reduce((s, v) => s + v, 0) : outer.extent * block;
      if (op.lo < 0 || op.hi > baseExtent) throw new ScopeError(`切片 [${op.lo},${op.hi}) 超出轴 “${op.axis}” 的逻辑范围 [0,${baseExtent})`);
      const outerLo = Math.floor(op.lo / block);
      const outerHi = Math.floor((op.hi - 1) / block);
      if (outerLo !== outerHi) throw new ScopeError(`切片 [${op.lo},${op.hi}) 跨越尾块边界，在该布局上无法表示为单一视图`);
      const innerLo = op.lo - outerLo * block;
      const newAxis = { name: op.axis, extent: op.hi - op.lo, stride: inner.stride, base: op.axis, logicalOffset: op.lo };
      const rest = map.axes.filter(a => a !== outer && a !== inner);
      return {
        ...map, kind: 'view', axes: orderViewAxes([...rest, newAxis]),
        offset: map.offset + outerLo * outer.stride + innerLo * inner.stride,
        sourceLayout: map.kind === 'view' ? map.sourceLayout : map.name,
      };
    }
    throw new ScopeError(`切片：作用域内找不到轴 “${op.axis}”`);
  }

  function applyBroadcast(map, op) {
    const idx = map.axes.findIndex(a => a.name === op.axis);
    if (idx < 0) throw new ScopeError(`广播：作用域内找不到轴 “${op.axis}”`);
    if (!(op.n >= 1)) throw new ScopeError('广播份数必须为正整数');
    const axes = map.axes.slice();
    axes[idx] = { ...axes[idx], extent: op.n, stride: 0, broadcast: true };
    return { ...map, kind: 'view', axes, sourceLayout: map.kind === 'view' ? map.sourceLayout : map.name };
  }

  function applyOp(map, op) {
    switch (op.kind) {
      case 'split': return applySplit(map, op);
      case 'order': return applyOrder(map, op);
      case 'slice': return applySlice(map, op);
      case 'broadcast': return applyBroadcast(map, op);
      case 'write': return { ...map, writes: true };
      default: throw new ScopeError(`未知变换种类 “${op.kind}”`);
    }
  }

  function resolveStep(step) {
    if (step.op) return step.op;
    const op = program.transforms.get(step.ref);
    if (!op) throw new ScopeError(`引用了未声明的变换 “${step.ref}”`);
    return op;
  }

  function evaluatePipe(startMap, steps) {
    let map = startMap;
    for (const s of steps) map = applyOp(map, resolveStep(s));
    return map;
  }

  // 管道形式的实体布局：从规范布局出发逐段求值。
  for (const [name, spec] of program.layouts) {
    if (spec.kind !== 'pipe') continue;
    const map = evaluatePipe(canonical, spec.steps);
    if (map.kind !== 'layout') throw new ScopeError(`布局 “${name}” 的变换链以视图结尾，不能作为实体布局`);
    layouts.set(name, { ...map, name, sourceLayout: name });
  }

  function sameShape(a, b) {
    return a.kind === 'layout' && b.kind === 'layout' && a.axes.length === b.axes.length
      && a.axes.every((ax, i) => ax.name === b.axes[i].name && ax.extent === b.axes[i].extent && ax.stride === b.axes[i].stride
        && JSON.stringify(ax.pad?.valid ?? null) === JSON.stringify(b.axes[i].pad?.valid ?? null));
  }

  function findMatchingLayout(map) {
    if (map.kind !== 'layout') return null;
    for (const [name, l] of layouts) if (sameShape(map, l)) return name;
    return null;
  }

  // 变换链求值：从规范布局出发；实体中间产物若与已声明布局同形同址则归并到该布局。
  function evaluateChain(ops, hint = '变换链') {
    let map = canonical;
    for (const opName of ops) {
      const op = program.transforms.get(opName);
      if (!op) throw new ScopeError(`${hint} 引用了未声明的变换 “${opName}”（已声明：${[...program.transforms.keys()].join(', ')}）`);
      map = applyOp(map, op);
      if (map.kind === 'layout' && map.name === null) {
        const hit = findMatchingLayout(map);
        if (hit) map = { ...map, name: hit, sourceLayout: hit };
      }
    }
    if (map.kind === 'layout' && map.name === null) {
      const name = `(未命名布局#${++unnamed})`;
      map = { ...map, name, sourceLayout: name };
      layouts.set(name, map);
    }
    return map;
  }

  function applyView(map, viewName) {
    const steps = program.views.get(viewName);
    if (!steps) throw new ScopeError(`未声明的视图 “${viewName}”（已声明：${[...program.views.keys()].join(', ')}）`);
    const out = evaluatePipe(map, steps);
    if (out.kind !== 'view') throw new ScopeError(`视图 “${viewName}” 的变换链没有产生视图`);
    return out;
  }

  // 轴坐标 → 逻辑坐标。maskPads 为真时填充槽返回 null，否则给出展开后的逻辑位置。
  function combine(map, axisCoord, maskPads) {
    const out = {};
    const groups = new Map();
    for (const a of map.axes) {
      const idx = axisCoord[a.name] ?? 0;
      if (a.role === 'outer' || a.role === 'inner') {
        let g = groups.get(a.group);
        if (!g) {
          g = { block: a.block, pad: map.axes.find(x => x.group === a.group && x.pad)?.pad };
          groups.set(a.group, g);
        }
        g[a.role] = idx;
      } else if (a.broadcast) {
        out[a.base] = a.logicalOffset ?? 0;
      } else {
        out[a.base] = (a.logicalOffset ?? 0) + idx;
      }
    }
    for (const [g, p] of groups) {
      const o = p.outer ?? 0;
      const i = p.inner ?? 0;
      if (maskPads && p.pad && i >= p.pad.valid[o]) return null;
      out[g] = o * p.block + i;
    }
    return out;
  }

  // 枚举产物：实体布局按物理槽，视图按视图坐标字典序。
  function entriesOf(map) {
    const out = [];
    if (map.kind === 'layout') {
      for (let offset = 0; offset < map.physicalSize; offset++) {
        const axisCoord = {};
        let rem = offset;
        for (const a of map.axes) {
          axisCoord[a.name] = Math.floor(rem / a.stride);
          rem %= a.stride;
        }
        const pseudo = combine(map, axisCoord, false);
        const logical = combine(map, axisCoord, true);
        out.push({ offset, axisCoord, pseudo, logical, pad: logical === null });
      }
      return out;
    }
    const idx = new Array(map.axes.length).fill(0);
    for (;;) {
      const axisCoord = {};
      let offset = map.offset;
      map.axes.forEach((a, i) => {
        axisCoord[a.name] = idx[i];
        offset += idx[i] * a.stride;
      });
      const pseudo = combine(map, axisCoord, false);
      const logical = combine(map, axisCoord, true);
      out.push({ offset, axisCoord, viewCoord: { ...axisCoord }, pseudo, logical, pad: logical === null });
      let i = map.axes.length - 1;
      while (i >= 0 && ++idx[i] === map.axes[i].extent) idx[i--] = 0;
      if (i < 0) break;
    }
    return out;
  }

  function canonicalIndex(logical) {
    let idx = 0;
    for (const b of canonicalOrder) {
      const v = logical[b];
      if (v === undefined) throw new ScopeError(`逻辑坐标缺少轴 “${b}”`);
      idx += v * canonicalStride[b];
    }
    return idx;
  }

  // 拆轴按 外块×块宽 展开后的行优先序号：填充槽落在其逻辑位置上，用于读回的规范逻辑序枚举。
  function expandedIndex(layoutMap, pseudo) {
    const expanded = {};
    for (const a of layoutMap.axes) if (a.role === 'outer') expanded[a.group] = a.extent * a.block;
    let idx = 0;
    for (const b of canonicalOrder) idx = idx * (expanded[b] ?? baseAxes.get(b)) + pseudo[b];
    return idx;
  }

  function keyOf(logical) {
    return JSON.stringify(Object.fromEntries(canonicalOrder.map(b => [b, logical[b]])));
  }

  function materialize(layoutMap) {
    if (!records) throw new ScopeError('没有 records，无法物化数值');
    const buf = new Array(layoutMap.physicalSize);
    for (const e of entriesOf(layoutMap)) buf[e.offset] = e.pad ? layoutMap.padValue : records.values[canonicalIndex(e.logical)];
    return buf;
  }

  function bufferFor(map) {
    const layoutMap = map.kind === 'view' ? (layouts.get(map.sourceLayout) ?? canonical) : map;
    if (!buffers.has(layoutMap.name)) buffers.set(layoutMap.name, materialize(layoutMap));
    return buffers.get(layoutMap.name);
  }

  const realEntries = map => entriesOf(map).filter(e => !e.pad);

  function expectedSequence(map) {
    if (!records) throw new ScopeError('没有 records，无法给出期望序列');
    return realEntries(map).map(e => records.values[canonicalIndex(e.logical)]);
  }

  return {
    program, records, canonical, canonicalOrder, layouts,
    views: program.views, reduce: program.reduce,
    applyOp, evaluateChain, applyView, entriesOf, realEntries,
    combineLogical: (m, c) => combine(m, c, true),
    combinePseudo: (m, c) => combine(m, c, false),
    canonicalIndex, expandedIndex, keyOf, bufferFor, expectedSequence,
    findMatchingLayout, sameShape,
  };
}
