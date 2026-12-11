<div align="center">

# CORTEX-VM

**别再让大模型在 10 万 Token 的聊天记录里盲人摸象了。**

面向 TypeScript 仓库的确定性编码 Agent —— 用编译器语义图替代 `grep/cat`，用固定预算状态帧替代追加式聊天日志，用隔离 Git Worktree 并发试错，只在红转绿验证与全量逐字节审查通过后产出可审阅补丁。

[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9.3-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/badge/Status-Experimental_Engine-orange)](#安全与验证边界)

</div>

---

## 为什么做 CORTEX-VM？

绝大多数主流 Coding Agent 本质上还是 **“聊天记录 + 终端 Bash + 字符串替换”** 的循环：
- 越跑上下文越脏（Context Rot），跑到一半开始失忆；
- 编译器 1 毫秒就知道的调用链和类型，模型非要花十几轮 `grep` 去猜；
- 直接在主工作区单轨改代码，改歪了就在补丁上打补丁。

**CORTEX-VM 换了一条路线：把 LLM 当作受控协处理器，把确定性工作全部交给编译器与运行时。**

| 维度 | 传统 ReAct Agent | CORTEX-VM |
| :--- | :--- | :--- |
| **代码理解** | `ls` / `grep` / `cat` 盲读整文件 | TypeScript AST 增量语义切片（调用者、被调用者、类型、测试） |
| **上下文管理** | 聊天历史无限追加 + 有损摘要 | 固定 UTF-8 字节预算的状态帧（Goal/Invariants/Facts/Slices/Deltas） |
| **代码修改** | 自由文本替换，常因缩进/漏引用翻车 | 受控语义指令（`patch`、`rename`、`replace_declaration`、`quick_fix`、`create_file`） |
| **试错方式** | 单线程直接改主目录 | 多个隔离 Git Worktree 并发探索，失败分支自动清理 |
| **质量门控** | 模型自写自测，容易“演戏通过” | 强制基线红 → 候选绿、零新增 TS 诊断/AST 规则违规、全量 Diff 分页审查 |
| **交付方式** | 直接改盘 | 默认 **Patch-Only**，人工审阅后显式 `apply` 才会写入目标仓库 |

---

## 核心能力

- **离线 TypeScript 语义内核**：无需调用大模型即可运行 `slice`（多跳符号切片）、`rename`（跨文件原子级语义重命名，保留 BOM/CRLF）、`diagnostics`（编译器诊断）和 `rule`（AST 级禁调/禁引守卫）。
- **双层模型协同**：**Tier 2** 负责结合基线报错与排序符号索引做多分支规划，并在候选通过后对完整 Diff 进行逐片审查；**Tier 1** 在新鲜上下文帧中执行单步有界修改与只读语义导航。
- **按需开启的硬核验证外挂**：
  - `--trace`：通过内存级 Node 原生 TS loader 捕获聚焦函数的真实入口参数与同步返回值（自动脱敏）。
  - `--mutants N`：基于 Git 暂存区做 Diff 级 AST 微变异门控，专治“刚好骗过测试的脆弱补丁”。
  - `--bootstrap-repro`：在无现成回归测试时，由模型生成声明式 JSON 用例并用固定本地 runner 执行（强制搭配 `--mutants N`）。
  - `--swarm`：针对类型诊断并行生成整声明替换提案，由父流程重绑定并完整验证。

---

## 快速开始（Windows PowerShell）

需要 **Node.js 24+** 与 **Git**。

```powershell
git clone https://github.com/icyaaaww/CORTEX-VM.git
cd CORTEX-VM
npm ci --ignore-scripts
node .\cli.mjs --help
```

### 1. 离线语义工具（不需要 API Key）

```powershell
# 查看某个符号的多跳语义切片（支持 symbol、path#symbol、path:line:column）
node .\cli.mjs slice .\my-ts-repo "src/auth.ts#verify" --hops 2

# 跨文件原子级语义重命名（1 起始行列号）
node .\cli.mjs rename .\my-ts-repo src/auth.ts 8 17 verifyToken

# 查看 TypeScript 编译器诊断
node .\cli.mjs diagnostics .\my-ts-repo

# 添加并查看 AST 规则守卫（保存在目标仓库 .cortex/rules.json）
node .\cli.mjs rule add .\my-ts-repo --id no-console --example "console.log(value)"
node .\cli.mjs rule list .\my-ts-repo
```

### 2. 运行 Agent 修复任务

配置任意兼容 OpenAI Chat Completions 的端点：

```powershell
$env:OPENAI_BASE_URL = "https://api.openai.com/v1"
$env:OPENAI_API_KEY = "你的密钥"
$env:CORTEX_TIER2_MODEL = "gpt-4.1"
$env:CORTEX_TIER1_MODEL = "gpt-4.1-mini"
```

启动运行（要求目标仓库 Git 工作区干净）：

```powershell
# 使用操作员指定的回归测试（JSON argv 数组，不经过 shell）
$testArgv = '["node","--test","test/validation.test.mjs"]'
node .\cli.mjs run .\my-ts-repo "修复输入解析，拒绝尾随字符" `
  --test-command $testArgv `
  --test-timeout-ms 30000 `
  --invariant "不得修改公共 API"

# 开启运行时值追踪、微变异门控与 Swarm
node .\cli.mjs run .\my-ts-repo "修复输入解析，拒绝尾随字符" `
  --test-command $testArgv --trace --mutants 8 --swarm

# 无现成测试时，使用声明式红绿自举（必须配合 --mutants）
node .\cli.mjs run .\my-ts-repo "修复输入解析，拒绝尾随字符" --bootstrap-repro --mutants 8
```

运行完成后会输出 `run-id`、证据文件与 `candidate.patch` 路径。**原仓库全程不会被修改**，审阅补丁确认无误后手动应用：

```powershell
node .\cli.mjs apply .\my-ts-repo <run-id>
```

---

## 测试与 Benchmark

### 本地测试套件

```powershell
npm test       # 运行根目录 *.test.mjs 单元与集成测试（无需真实模型凭证）
npm run smoke  # 运行本地脚本化 HTTP provider 端到端用例
```

### 历史回归 Benchmark

项目在 `bench/` 下维护了两套独立的真实开源 TypeScript 历史回归校准集（覆盖 `unjs/ufo`、`unjs/defu`、`unjs/pathe`，以及 `Valibot`、`Hono`、`SuperJSON`）：

- `node .\bench\run.mjs`：10 例历史回归 runner（离线 oracle 校验保存在 `bench/outcomes-expanded.json`）。
- `node .\bench\diverse-coordinator\validate.mjs`：4 例跨生态高难度 held-out 校准集，详见 [bench/DIVERSE.md](bench/DIVERSE.md) 与盲测协议 [bench/blind/PROTOCOL.md](bench/blind/PROTOCOL.md)。
- `bench/supplemental-omp*.json`：独立使用本地 `omp` CLI 对部分历史回归进行的补充实验记录与校正说明（不代表完整上游测试套件成绩，也不作为与 Claude Code / Codex 的盲测对比结论）。

---

## 安全与验证边界

为了保持诚实与可控，请了解以下边界：

1. **非 OS 级沙箱**：`--test-command`、`--test-setup-command` 和固定 runner 均以 `shell: false` 启动，并剔除常见 API Key/代理环境变量、设置离线提示，但**没有启用 OS 级网络隔离或 Node Permission Model**。请仅对可信仓库和可信命令使用。
2. **模型零特权**：模型永远拿不到 Shell、任意工具或联网权限，只能看到受字节预算约束的 JSON 状态帧；测试/配置文件受保护，禁止模型修改。
3. **证据存放在仓库外**：候选补丁与完整请求/响应日志默认保存在仓库外的用户数据目录（可通过 `CORTEX_DATA_DIR` 指定）。
4. **人工最终把关**：Tier 0 编译器/规则检查、有限变异门控与模型 Critic 审查均不能替代形式化等价证明，最终是否合并仍需操作员审阅后显式 `apply`。
