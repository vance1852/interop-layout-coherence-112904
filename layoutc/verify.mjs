// 读回核对：旧特征二进制只带物理布局与实际读取的区域。
// 同址：记录的布局名、轴序、覆盖盒与本次生成的产物结构一致，覆盖槽的物理地址集合相同。
// 同义：physicalValues 与生成缓冲在规范逻辑序下逐位相等；填充槽必须仍是填充值。
// 部分读回不能充当全轴验证：任一基本轴未覆盖完整即列出。
import { cartesian } from './model.mjs';

// 覆盖盒（记录轴序下的闭区间）→ 槽位枚举，按规范逻辑序（拆轴展开、填充按逻辑位置插入）排序。
function boxEntries(model, layout, covered) {
  const [lo, hi] = covered;
  const box = [];
  for (const combo of cartesian(hi.map((h, i) => h - lo[i] + 1))) {
    const axisCoord = {};
    let offset = layout.offset;
    layout.axes.forEach((a, i) => {
      axisCoord[a.name] = lo[i] + combo[i];
      offset += (lo[i] + combo[i]) * a.stride;
    });
    const pseudo = model.combinePseudo(layout, axisCoord);
    const logical = model.combineLogical(layout, axisCoord);
    box.push({ offset, axisCoord, pseudo, logical, pad: logical === null });
  }
  box.sort((p, q) => model.expandedIndex(layout, p.pseudo) - model.expandedIndex(layout, q.pseudo));
  return box;
}

// 坐标在规范逻辑序枚举中的序号（用于判断读回值是否覆盖到它）。
function sequenceOf(model, layout, covered, axisCoord) {
  const target = model.expandedIndex(layout, model.combinePseudo(layout, axisCoord));
  const box = boxEntries(model, layout, covered);
  const idx = box.findIndex(e => model.expandedIndex(layout, e.pseudo) === target);
  return idx < 0 ? null : idx;
}

function verifyOne(model, r, currentEdition) {
  const layout = model.layouts.get(r.layout);
  if (!layout) return { id: r.id, layout: r.layout, sameAddress: false, reason: `记录引用了未知布局 “${r.layout}”` };
  const axes = layout.axes.map(a => a.name);
  if (r.axes && JSON.stringify(r.axes) !== JSON.stringify(axes)) {
    return { id: r.id, layout: r.layout, sameAddress: false, reason: `轴序不一致：记录 ${JSON.stringify(r.axes)} ≠ 生成 ${JSON.stringify(axes)}` };
  }
  const [lo, hi] = r.covered;
  const ok = Array.isArray(lo) && Array.isArray(hi) && lo.length === axes.length && hi.length === axes.length
    && lo.every((v, i) => Number.isInteger(v) && v >= 0 && v <= hi[i])
    && hi.every((v, i) => Number.isInteger(v) && v < layout.axes[i].extent);
  if (!ok) return { id: r.id, layout: r.layout, sameAddress: false, reason: `覆盖区 ${JSON.stringify(r.covered)} 越界或维数不符` };

  const box = boxEntries(model, layout, r.covered);
  const provided = r.physicalValues ?? [];
  const buffer = model.bufferFor(layout);
  const mismatches = [];
  if (provided.length > box.length) mismatches.push({ note: `回读值 ${provided.length} 个多于覆盖槽位 ${box.length} 个` });
  const validatedKeys = [];
  for (let i = 0; i < provided.length && i < box.length; i++) {
    const actual = buffer[box[i].offset];
    if (provided[i] !== actual) {
      mismatches.push({ sequence: i, offset: box[i].offset, logical: box[i].logical ?? box[i].pseudo, expected: provided[i], actual });
    } else if (!box[i].pad) {
      validatedKeys.push(model.keyOf(box[i].logical));
    }
  }
  const coveredKeys = [...new Set(box.filter(e => !e.pad).map(e => model.keyOf(e.logical)))];
  const axisCoverage = model.canonicalOrder.map(base => {
    const extent = model.program.axes.get(base);
    const seen = new Set(box.filter(e => !e.pad).map(e => e.logical[base]));
    return { axis: base, covered: seen.size, extent, full: seen.size === extent };
  });
  const partialAxes = axisCoverage.filter(a => !a.full).map(a => a.axis);
  return {
    id: r.id,
    layout: r.layout,
    edition: r.edition,
    sameAddress: true,
    valueStatus: provided.length ? (mismatches.length ? 'mismatch' : 'match') : 'absent',
    mismatches,
    coveredSlots: box.length,
    coveredRealSlots: box.filter(e => !e.pad).length,
    coveredPadSlots: box.filter(e => e.pad).length,
    providedValues: provided.length,
    validatedKeys,
    coveredKeys,
    axisCoverage,
    fullAxisValidation: partialAxes.length === 0,
    note: partialAxes.length
      ? `部分读回不能充当全轴验证：${partialAxes.join('、')}`
      : provided.length ? '覆盖区完整' : '未回读数值，同义性仅有结构保证',
    editionNote: r.edition < currentEdition ? `读回版本 ${r.edition} 早于当前版本 ${currentEdition}，数值以本次比对为准` : null,
  };
}

function verifyProofs(model, records, readbacks) {
  const out = [];
  for (const p of records.viewProof ?? []) {
    const rb = records.readback.find(x => x.id === p.id);
    const report = readbacks.find(x => x.id === p.id);
    if (!rb || !report?.sameAddress) {
      out.push({ id: p.id, status: 'fail：读回记录不可用' });
      continue;
    }
    const layout = model.layouts.get(rb.layout);
    if (p.padCoordinates) {
      for (const coord of p.padCoordinates) {
        const axisCoord = {};
        layout.axes.forEach((a, i) => { axisCoord[a.name] = coord[i]; });
        const isPad = model.combineLogical(layout, axisCoord) === null;
        const inBox = rb.covered[0].every((v, i) => coord[i] >= v && coord[i] <= rb.covered[1][i]);
        const seq = inBox ? sequenceOf(model, layout, rb.covered, axisCoord) : null;
        const returned = seq !== null && seq < (rb.physicalValues?.length ?? 0);
        if (p.sample !== undefined && coord[0] !== p.sample) {
          out.push({ id: p.id, coordinate: coord, status: `fail：证明样本 ${p.sample} 与坐标 ${JSON.stringify(coord)} 不符` });
          continue;
        }
        out.push({
          id: p.id,
          coordinate: coord,
          isPad,
          covered: inBox,
          valueReturned: returned,
          status: !isPad ? 'fail：该坐标不是填充槽'
            : !inBox ? 'missing：填充坐标未被读回覆盖'
            : !returned ? 'missing：填充值未随读回返回'
            : 'ok',
        });
      }
    }
    if (p.originalEdition !== undefined) {
      out.push({
        id: p.id,
        originalEdition: p.originalEdition,
        edition: rb.edition,
        status: p.originalEdition === rb.edition ? 'ok' : `stale：证明版本 ${p.originalEdition} 与读回版本 ${rb.edition} 不符`,
      });
    }
  }
  return out;
}

export function verifyRecords(model, records) {
  const problems = [];
  const tf = records.tailFloor;
  if (tf) {
    // tailFloor.channel 记的是颜色轴的维度；对照源声明中同维度轴上的拆轴参数。
    const splits = [...model.program.transforms.values()].filter(op => op.kind === 'split');
    const hit = splits.some(op => op.block === tf.block && op.pad === tf.padding && model.program.axes.get(op.axis) === tf.channel);
    if (!hit) problems.push(`records.tailFloor（维度 ${tf.channel} @块宽 ${tf.block} pad=${tf.padding}）与源声明的拆轴参数不符`);
  }
  const currentEdition = Math.max(...records.readback.map(r => r.edition));
  const readbacks = records.readback.map(r => verifyOne(model, r, currentEdition));
  const proofs = verifyProofs(model, records, readbacks);

  // 汇总缺少的验证：未比值的逻辑坐标、各布局未覆盖的地址、未回读的填充证明。
  const allKeys = new Map();
  for (const combo of cartesian(model.canonical.axes.map(a => a.extent))) {
    const logical = Object.fromEntries(model.canonicalOrder.map((b, i) => [b, combo[i]]));
    allKeys.set(model.keyOf(logical), logical);
  }
  const validated = new Set();
  const addressCovered = new Map([...model.layouts.keys()].map(n => [n, new Set()]));
  for (const rb of readbacks) {
    if (!rb.sameAddress) continue;
    for (const k of rb.validatedKeys) validated.add(k);
    const set = addressCovered.get(rb.layout);
    if (set) for (const k of rb.coveredKeys) set.add(k);
  }
  const missing = {
    unvalidatedValues: [...allKeys.entries()].filter(([k]) => !validated.has(k)).map(([, v]) => v),
    uncoveredAddresses: Object.fromEntries(
      [...addressCovered].map(([n, set]) => [n, [...allKeys.entries()].filter(([k]) => !set.has(k)).map(([, v]) => v)]),
    ),
    padProofsMissing: proofs.filter(p => typeof p.status === 'string' && p.status.startsWith('missing')),
    editionNotes: readbacks.map(r => r.editionNote).filter(Boolean),
  };
  return { problems, currentEdition, readbacks, proofs, missing, valueValidatedKeys: validated };
}
