// 查询：工程师用另一份变换链和合成特征重跑后，
// 查生产实物的逻辑坐标、适用视图及缺少的验证。

export function queryChain(model, records, verifyReport, chainId) {
  const chain = records.chains.find(c => c.id === chainId);
  if (!chain) throw new Error(`未知变换链 “${chainId}”（已有：${records.chains.map(c => c.id).join(', ')}）`);
  const artifact = model.evaluateChain(chain.ops, `变换链 ${chainId}`);
  const entries = model.entriesOf(artifact);
  const validated = verifyReport.valueValidatedKeys;

  const logicalCoordinates = entries.map(e => ({
    logical: e.logical,
    coordinate: e.viewCoord ?? e.axisCoord,
    offset: e.offset,
    pad: e.pad,
    valueValidated: e.pad ? null : validated.has(model.keyOf(e.logical)),
  }));

  const applicableViews = [...model.views.keys()].map(name => {
    try {
      const v = model.applyView(artifact, name);
      return {
        view: name,
        applicable: true,
        offset: v.offset,
        axes: v.axes.map(a => ({ name: a.name, extent: a.extent, stride: a.stride })),
      };
    } catch (e) {
      return { view: name, applicable: false, reason: e.message };
    }
  });

  const unvalidated = logicalCoordinates.filter(e => !e.pad && !e.valueValidated).map(e => e.logical);
  return {
    chain: chain.id,
    ops: chain.ops,
    artifact: {
      name: artifact.name,
      kind: artifact.kind,
      sourceLayout: artifact.sourceLayout,
      writes: artifact.writes,
      axes: artifact.axes.map(a => ({
        name: a.name,
        extent: a.extent,
        stride: a.stride,
        ...(a.pad ? { pad: a.pad } : {}),
      })),
      physicalSize: artifact.physicalSize,
    },
    logicalCoordinates,
    applicableViews,
    missingValidations: {
      unvalidatedLogical: unvalidated,
      count: unvalidated.length,
      padsInArtifact: entries.filter(e => e.pad).length,
      refer: 'verify 的 missing 字段给出全局缺少的验证',
    },
  };
}
