# 跨端张量布局声明的可组合变换与视图验证

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 交换约定

indices 从 0 起，约定行优先。logicalShape 只含真实特征。readback 写明实际覆盖，值仅作合成复演。alignment 和 scratch 均以逻辑标量槽数计。

## 读取资料

使用 Node.js 24.22.2，依赖为标准库。在项目根目录运行 node --test 核对交换资料，运行 node input.mjs 可查看源声明大小及记录根字段。亦可给读取入口传入相同格式的另一个资料目录。manifest.json 保存源声明和记录原始字节的 SHA-256。
