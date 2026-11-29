// 端点编译：核对每个产物在每个外设上的跨步种类、对齐与暂存区，
// 决定保留合法视图还是分块搬移；填充槽不进入搬移序列，对齐余量不计入样本。

const alignUp = (n, a) => Math.ceil(n / a) * a;
const alignDown = (n, a) => Math.floor(n / a) * a;

// 跨步种类：dense（密排）/ blockN（尾维块宽 N 的分块布局）/ strided（其它跨步视图）。
export function strideKind(map) {
  if (map.axes.some(a => a.stride === 0)) return 'strided';
  const inner = map.axes[map.axes.length - 1];
  if (map.axes.some(a => a.pad)) {
    const blockOk = inner.pad && inner.extent === inner.block && inner.stride === 1;
    const stridesOk = map.axes.every(a => a.stride === 1 || a.stride % inner.block === 0);
    return blockOk && stridesOk ? `block${inner.block}` : 'padded';
  }
  let expect = 1;
  for (let i = map.axes.length - 1; i >= 0; i--) {
    if (map.axes[i].stride !== expect) return 'strided';
    expect *= map.axes[i].extent;
  }
  return map.offset === 0 && expect === map.physicalSize ? 'dense' : 'strided';
}

export function alignmentOk(map, target) {
  if (map.offset % target.alignment !== 0) return false;
  if (map.kind === 'layout' && map.physicalSize % target.alignment !== 0) return false;
  return true;
}

export function planMap(model, map, artifactId, targetName, target) {
  const kind = strideKind(map);
  const supported = target.strides.includes('any') || target.strides.includes(kind);
  const aligned = alignmentOk(map, target);
  const total = model.entriesOf(map).length;
  const real = model.realEntries(map);
  const pads = total - real.length;
  const base = { target: targetName, artifact: artifactId, kind };

  if (supported && aligned) {
    return {
      ...base,
      decision: 'view',
      scratchUsed: 0,
      samplesServed: real.length,
      padsMasked: pads,
      note: pads ? '保留合法视图，填充槽随格式一并遮蔽' : '保留合法视图',
    };
  }

  // 搬移：按真实槽序列切成对齐容量大小的块，块内按源地址连续性合并为段。
  const capacity = alignDown(target.scratch, target.alignment);
  if (capacity < 1) {
    return { ...base, decision: 'impossible', reason: `暂存区 ${target.scratch} 槽放不下一个对齐槽（对齐 ${target.alignment}）` };
  }
  const tiles = [];
  for (let start = 0; start < real.length; start += capacity) {
    const chunk = real.slice(start, start + capacity);
    const runs = [];
    for (const e of chunk) {
      const last = runs[runs.length - 1];
      if (last && e.offset === last.offset + last.length) last.length++;
      else runs.push({ offset: e.offset, length: 1 });
    }
    tiles.push({ runs, slots: chunk.length, footprint: alignUp(chunk.length, target.alignment) });
  }
  const scratchUsed = tiles.length ? Math.max(...tiles.map(t => t.footprint)) : 0;

  // 复演：按分块从源缓冲聚集，核对与逻辑序列一致，且样本数不含填充。
  const buffer = model.bufferFor(map);
  const served = [];
  for (const t of tiles) for (const r of t.runs) for (let i = 0; i < r.length; i++) served.push(buffer[r.offset + i]);
  const expected = model.expectedSequence(map);
  const verified = served.length === expected.length && served.every((v, i) => v === expected[i]);

  return {
    ...base,
    decision: 'materialize',
    outKind: 'dense',
    fromKind: kind,
    reason: !supported ? `端点不支持跨步种类 “${kind}”` : `对齐 ${target.alignment} 不满足`,
    tiles,
    scratchUsed,
    samplesServed: served.length,
    padsMasked: pads,
    verified,
    note: '填充槽不进入搬移序列，对齐余量不计入样本',
  };
}

// 全部产物 × 全部端点：实体布局、变换链产物、声明视图在每个适用布局上。
export function planAll(model, records) {
  const artifacts = [];
  for (const [name, map] of model.layouts) artifacts.push({ id: `layout:${name}`, map });
  for (const c of records.chains) artifacts.push({ id: `chain:${c.id}`, map: model.evaluateChain(c.ops, `变换链 ${c.id}`) });
  for (const v of model.views.keys()) {
    for (const [ln, lm] of model.layouts) {
      try {
        artifacts.push({ id: `view:${v}@${ln}`, map: model.applyView(lm, v) });
      } catch (e) {
        artifacts.push({ id: `view:${v}@${ln}`, error: e.message });
      }
    }
  }
  const out = {};
  for (const a of artifacts) {
    if (a.error) {
      out[a.id] = { applicable: false, reason: a.error };
      continue;
    }
    out[a.id] = {};
    for (const [tn, t] of Object.entries(records.targets)) out[a.id][tn] = planMap(model, a.map, a.id, tn, t);
  }
  return out;
}
