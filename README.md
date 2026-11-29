# 跨端张量布局声明的可组合变换与视图验证

fixtures/program.txt 保存源声明。fixtures/records.json 保存与之对应的合成工位记录（目标端点、变换链、读回与证明）。manifest.json 保存两者原始字节的 SHA-256。

## 交换约定

indices 从 0 起，约定行优先。logicalShape 只含真实特征，顺序与轴表形式的布局（plain）一致。readback 的 covered 为记录轴序下的闭区间盒；physicalValues 按规范逻辑序（拆轴按 外块→块内 展开、填充槽按逻辑位置插入）枚举覆盖区的前缀，值仅作合成复演。alignment 和 scratch 均以逻辑标量槽数计。edition 单调递增，当前版本取读回中的最大值。

## 源语言（fixtures/program.txt）

- `axes 名=维度, …` 声明基本轴（全局作用域）。
- `transform 名 = split(轴,块宽[,pad=值]) | order(轴,…) | slice(轴,起,止) | broadcast(轴,份数) | write()` 声明具名变换。轴名在应用处的作用域内解析：拆轴引入的 `轴.outer`/`轴.inner` 仅在拆分之后可见；同名轴重复定位、转置不是当前轴的排列、切片越界、不整除却未声明 pad 值，都会在应用时报出。
- `layout 名 = [轴,…]` 或 `layout 名 = 变换 |> …` 声明实体布局（物化新缓冲，行优先密排，含填充槽）。
- `view 名 = 变换 |> …` 声明视图（不物化，只记偏移与跨步；广播轴跨步为 0）。
- `reduce sum(轴) excludes padding` 声明归约口径：求和必须排除填充。

## 命令

- `node input.mjs [资料目录]`：读取并核对交换资料原始字节。
- `node layoutc/cli.mjs [资料目录] report`：完整报告（分析 + 端点计划 + 读回核对 + 各链查询）。
- `node layoutc/cli.mjs [资料目录] analyze`：三项分析，反例给出可观察的逻辑下标——
  - 尾块消除：复合变换后 `sum(channel)` 的求和项是否仍落入填充槽（链 a 可消除，链 c 给出反例 `(sample=0,x=0)`：朴素求和 -287 ≠ 有效求和 10）；
  - 视图合并：head 与 tail 看起来连续，plain 上可合并为 `slice(channel,0,5)`，block 上在 `(sample=0,x=0,channel=4)` 处物理偏移由 3 跳到 12，不能合并；
  - 广播写别名：链 b 中 `(sample=0,x=0,channel=0)` 与 `(sample=1,x=0,channel=0)` 指向同一物理槽 0，后写覆盖先写。
- `node layoutc/cli.mjs [资料目录] compile`：每个布局/链/视图产物在每个端点上的保留或搬移计划。
- `node layoutc/cli.mjs [资料目录] verify`：读回记录的同址同义核对与缺少的验证。
- `node layoutc/cli.mjs [资料目录] query <链id>`：生产实物的逻辑坐标、适用视图、缺少的验证。

## 核对口径

- 同址：记录的布局名、轴序、覆盖盒与本次生成的产物结构一致，覆盖槽的物理地址集合相同；越界或轴序不符即不同址。
- 同义：physicalValues 与生成缓冲在规范逻辑序下逐位相等；填充槽必须仍是填充值，不得当作真实样本。
- 部分读回不能充当全轴验证：任一基本轴未覆盖完整即列出（p1 只覆盖 sample=0，不能充当 sample 全轴验证）。
- 端点计划：跨步种类受支持且对齐满足则保留合法视图，否则按暂存区分块搬移；填充槽不进入搬移序列，对齐余量不计入样本；搬移计划逐位复演核对。

运行 `node --test` 核对全部行为（Node.js 24.22.2，仅标准库）。
