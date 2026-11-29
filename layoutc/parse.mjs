// 布局声明源语言：逐行解析与作用域解析。
// 语法概览：
//   axes 名=维度, …
//   transform 名 = split(轴,块宽[,pad=值]) | order(轴,…) | slice(轴,起,止) | broadcast(轴,份数) | write()
//   layout 名 = [轴,…] | 变换或引用 |> …
//   view 名 = 变换或引用 |> …
//   reduce sum(轴) excludes padding

export class ParseError extends Error {
  constructor(message, line) {
    super(line == null ? message : `第 ${line} 行：${message}`);
    this.name = 'ParseError';
  }
}

const TRANSFORM_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const AXIS_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/;

// 按顶层分隔符切分（忽略括号内部）。
function splitTopLevel(text, sep) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (depth === 0 && text.startsWith(sep, i)) {
      parts.push(text.slice(start, i));
      i += sep.length - 1;
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts.map(s => s.trim()).filter(s => s.length > 0);
}

function parseInteger(text, what, line) {
  if (!/^-?\d+$/.test(text)) throw new ParseError(`${what}应为整数，实得 “${text}”`, line);
  return Number(text);
}

function parseAxisName(text, line) {
  if (!AXIS_NAME.test(text)) throw new ParseError(`非法轴名 “${text}”`, line);
  return text;
}

export function parseOp(text, line) {
  const m = text.match(/^([A-Za-z_][A-Za-z0-9_-]*)\((.*)\)$/s);
  if (!m) throw new ParseError(`无法解析变换 “${text}”`, line);
  const args = m[2].trim() ? splitTopLevel(m[2], ',') : [];
  switch (m[1]) {
    case 'split': {
      if (args.length < 2 || args.length > 3) throw new ParseError('split 需要 split(轴,块宽[,pad=值])', line);
      let pad;
      if (args.length === 3) {
        const p = args[2].match(/^pad=(-?\d+)$/);
        if (!p) throw new ParseError(`split 第三参数应为 pad=值，实得 “${args[2]}”`, line);
        pad = Number(p[1]);
      }
      return { kind: 'split', axis: parseAxisName(args[0], line), block: parseInteger(args[1], '块宽', line), pad };
    }
    case 'order': {
      if (!args.length) throw new ParseError('order 需要至少一个轴', line);
      return { kind: 'order', axes: args.map(a => parseAxisName(a, line)) };
    }
    case 'slice': {
      if (args.length !== 3) throw new ParseError('slice 需要 slice(轴,起,止)', line);
      return {
        kind: 'slice',
        axis: parseAxisName(args[0], line),
        lo: parseInteger(args[1], '切片起点', line),
        hi: parseInteger(args[2], '切片终点', line),
      };
    }
    case 'broadcast': {
      if (args.length !== 2) throw new ParseError('broadcast 需要 broadcast(轴,份数)', line);
      return { kind: 'broadcast', axis: parseAxisName(args[0], line), n: parseInteger(args[1], '广播份数', line) };
    }
    case 'write': {
      if (args.length) throw new ParseError('write 不接受参数', line);
      return { kind: 'write' };
    }
    default:
      throw new ParseError(`未知变换 “${m[1]}”`, line);
  }
}

function parseStep(text, line) {
  return text.includes('(') ? { op: parseOp(text, line) } : { ref: text };
}

export function parseProgram(source) {
  const decls = [];
  source.split('\n').forEach((raw, i) => {
    const line = raw.replace(/#.*/, '').trim();
    if (!line) return;
    const no = i + 1;
    let m;
    if ((m = line.match(/^axes\s+(.+)$/))) {
      const entries = splitTopLevel(m[1], ',').map(part => {
        const e = part.match(/^([A-Za-z_][A-Za-z0-9_]*)=(-?\d+)$/);
        if (!e) throw new ParseError(`axes 条目应为 名=维度，实得 “${part}”`, no);
        return { name: e[1], extent: Number(e[2]) };
      });
      decls.push({ kind: 'axes', entries, line: no });
    } else if ((m = line.match(/^transform\s+(\S+)\s*=\s*(.+)$/))) {
      if (!TRANSFORM_NAME.test(m[1])) throw new ParseError(`非法变换名 “${m[1]}”`, no);
      decls.push({ kind: 'transform', name: m[1], op: parseOp(m[2], no), line: no });
    } else if ((m = line.match(/^layout\s+(\S+)\s*=\s*(.+)$/))) {
      const list = m[2].trim().match(/^\[(.*)\]$/);
      if (list) {
        decls.push({ kind: 'layout', name: m[1], spec: { kind: 'list', axes: splitTopLevel(list[1], ',').map(a => parseAxisName(a, no)) }, line: no });
      } else {
        decls.push({ kind: 'layout', name: m[1], spec: { kind: 'pipe', steps: splitTopLevel(m[2], '|>').map(s => parseStep(s, no)) }, line: no });
      }
    } else if ((m = line.match(/^view\s+(\S+)\s*=\s*(.+)$/))) {
      decls.push({ kind: 'view', name: m[1], steps: splitTopLevel(m[2], '|>').map(s => parseStep(s, no)), line: no });
    } else if ((m = line.match(/^reduce\s+sum\(([^)]+)\)\s+excludes\s+padding$/))) {
      decls.push({ kind: 'reduce', axis: parseAxisName(m[1].trim(), no), excludesPadding: true, line: no });
    } else {
      throw new ParseError(`无法解析声明 “${line}”`, no);
    }
  });
  return resolveProgram(decls);
}

// 作用域解析：定位同名轴、查重、核对引用与基本维度约束。
export function resolveProgram(decls) {
  const axes = new Map();
  for (const d of decls) {
    if (d.kind !== 'axes') continue;
    for (const e of d.entries) {
      if (axes.has(e.name)) throw new ParseError(`轴 “${e.name}” 重复声明`, d.line);
      if (!(e.extent >= 1)) throw new ParseError(`轴 “${e.name}” 维度必须为正整数`, d.line);
      axes.set(e.name, e.extent);
    }
  }
  if (!axes.size) throw new ParseError('源声明缺少 axes 行');

  const transforms = new Map();
  for (const d of decls) {
    if (d.kind !== 'transform') continue;
    if (transforms.has(d.name)) throw new ParseError(`变换 “${d.name}” 重复声明`, d.line);
    transforms.set(d.name, d.op);
  }

  const layouts = new Map();
  const views = new Map();
  let reduce = null;
  const checkSteps = (steps, owner, line) => {
    for (const s of steps) {
      if (!s.ref) continue;
      if (!TRANSFORM_NAME.test(s.ref)) throw new ParseError(`${owner} 引用了非法变换名 “${s.ref}”`, line);
      if (!transforms.has(s.ref)) throw new ParseError(`${owner} 引用了未声明的变换 “${s.ref}”`, line);
    }
  };
  for (const d of decls) {
    if (d.kind === 'layout') {
      if (layouts.has(d.name)) throw new ParseError(`布局 “${d.name}” 重复声明`, d.line);
      if (d.spec.kind === 'list') {
        const want = [...axes.keys()].sort().join();
        const got = [...d.spec.axes].sort().join();
        if (want !== got) throw new ParseError(`布局 “${d.name}” 的轴表必须恰好覆盖全部基本轴（${[...axes.keys()].join(', ')}）`, d.line);
      } else {
        checkSteps(d.spec.steps, `布局 “${d.name}”`, d.line);
      }
      layouts.set(d.name, d.spec);
    } else if (d.kind === 'view') {
      if (views.has(d.name)) throw new ParseError(`视图 “${d.name}” 重复声明`, d.line);
      checkSteps(d.steps, `视图 “${d.name}”`, d.line);
      views.set(d.name, d.steps);
    } else if (d.kind === 'reduce') {
      if (reduce) throw new ParseError('reduce 只能声明一次', d.line);
      if (!axes.has(d.axis)) throw new ParseError(`reduce 的轴 “${d.axis}” 不在作用域内`, d.line);
      reduce = { axis: d.axis, excludesPadding: d.excludesPadding };
    }
  }
  return { axes, transforms, layouts, views, reduce };
}
