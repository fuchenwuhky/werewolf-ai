# dd5b2a9 独立反例

在仓库根执行 `node artifacts/acceptance/C01/backend/ACC-R1/dd5b2a9/probes.cjs`。

探针只读取源码：虚拟文件系统模拟循环与不存在的 saves；虚拟子进程模拟覆盖率异常；恢复路由通过临时回环 HTTP 端口运行，文件读取故障限于一个不存在的虚拟路径。不构造真实 Api，不读取配置、密钥、玩家存档，不执行模型请求，不创建或删除数据目录。

退出码 0 仅表示探针正常执行；JSON 中 `actual` 与 `expected` 的差异才是验收结果。这里不是交付方新增的产品回归测试。

- `probes.cjs`：独立反例及只读结构清点。
- `results.json`：在受测提交上的实际输出。
- `verification.json`：整体验证摘要及边界。

本目录用局部 .gitattributes 固定 LF，确保文本证据的字节哈希在 Windows 检出后仍可核对；不改变项目其他文件的行尾规则。
