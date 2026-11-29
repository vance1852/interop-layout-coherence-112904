// 布局声明编译器命令行：
//   node layoutc/cli.mjs [资料目录] report          完整报告（默认）
//   node layoutc/cli.mjs [资料目录] analyze         尾块消除 / 视图合并 / 广播写别名（含反例）
//   node layoutc/cli.mjs [资料目录] compile         各产物 × 各端点的保留或搬移计划
//   node layoutc/cli.mjs [资料目录] verify          读回记录的同址同义核对与缺少的验证
//   node layoutc/cli.mjs [资料目录] query <链id>    生产实物的逻辑坐标、适用视图、缺少的验证
import { readInput } from '../input.mjs';
import { parseProgram } from './parse.mjs';
import { buildModel } from './model.mjs';
import { runAnalyses } from './analyze.mjs';
import { planAll } from './plan.mjs';
import { verifyRecords } from './verify.mjs';
import { queryChain } from './query.mjs';

const COMMANDS = new Set(['report', 'analyze', 'compile', 'verify', 'query']);

async function main() {
  let [dir, command, arg] = process.argv.slice(2);
  if (dir && COMMANDS.has(dir)) {
    arg = command;
    command = dir;
    dir = 'fixtures';
  }
  dir ??= 'fixtures';
  command ??= 'report';

  const { source, records } = await readInput(dir);
  const program = parseProgram(source.toString('utf8'));
  const model = buildModel(program, records);

  let out;
  switch (command) {
    case 'analyze':
      out = runAnalyses(model, records);
      break;
    case 'compile':
      out = planAll(model, records);
      break;
    case 'verify':
      out = verifyRecords(model, records);
      break;
    case 'query': {
      if (!arg) throw new Error('用法：node layoutc/cli.mjs [资料目录] query <链id>');
      out = queryChain(model, records, verifyRecords(model, records), arg);
      break;
    }
    case 'report': {
      const verify = verifyRecords(model, records);
      out = {
        analyses: runAnalyses(model, records),
        plans: planAll(model, records),
        verify,
        chains: Object.fromEntries(records.chains.map(c => [c.id, queryChain(model, records, verify, c.id)])),
      };
      break;
    }
    default:
      throw new Error(`未知命令 “${command}”（可用：${[...COMMANDS].join(', ')}）`);
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch(err => {
  console.error(`${err.name ?? 'Error'}: ${err.message}`);
  process.exit(1);
});
