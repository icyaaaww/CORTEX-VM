# CORTEX-VM

面向 TypeScript 仓库的本地编码 Agent：可在本地查询符号、语义重命名、查看诊断和维护 AST 规则。CLI 的 `run` 才会调用配置的模型服务，在临时 Git worktree 中修改和验证候选；它不会把候选写回目标仓库。审阅补丁后，操作员可单独执行 `apply`。

`run` 有三种验证模式：操作员提供的回归测试、`--bootstrap-repro` 生成的复现用例，或 `--type-contract-mode model|operator` 冻结的 TypeScript 类型契约。复现用例和模型提出的契约都是假设，不是独立规格；类型契约不要求行为测试。

## 安装（Windows PowerShell）

```powershell
cd E:\CORTEX-VM
npm ci --ignore-scripts
node .\cli.mjs --help
```

需要 Node.js 24+ 与 Git。`package.json` 固定了 TypeScript 版本。调用模型前设置兼容 OpenAI Chat Completions 的服务：

```powershell
$env:OPENAI_BASE_URL = 'https://api.openai.com/v1'
$env:OPENAI_API_KEY = '你的密钥'
$env:CORTEX_TIER2_MODEL = 'gpt-4.1'       # 未设置时的默认值
$env:CORTEX_TIER1_MODEL = 'gpt-4.1-mini'  # 未设置时的默认值
```

模型请求默认超时 120000 ms，`CORTEX_MODEL_TIMEOUT_MS` 可设为 1000–600000；对明确的瞬态传输错误默认重试 1 次，`CORTEX_MODEL_RETRIES` 可设为 1 或 2。运行前请确认可以向所选服务披露目标、不变量、必要的声明源码、类型或失败摘要，以及供审查的完整候选 diff（按帧分段发送）。启用 `--history` 还可能发送提交 ID、标题和修改摘要；`--trace` 可能发送限额、脱敏后的参数或返回值。不要在目标、测试输出或示例数据中放入秘密。API 密钥从环境读取，用于向配置的服务鉴权；可信测试和准备子进程会过滤常见凭据与代理变量。

## CLI

```powershell
node .\cli.mjs slice .\my-ts-repo 'src/auth.ts#verify' --hops 2
node .\cli.mjs rename .\my-ts-repo src/auth.ts 8 17 verifyToken
node .\cli.mjs diagnostics .\my-ts-repo
node .\cli.mjs rule add .\my-ts-repo --id no-console --example 'console.log(value)'
node .\cli.mjs rule list .\my-ts-repo

# 默认：操作员提供 JSON argv；不会经过 shell。基线必须有可识别的断言失败。
$testArgv = '["node","--test","test/validation.test.mjs"]'
$setupArgv = '["node","scripts/prepare-test.mjs"]' # 可选的可信准备命令
node .\cli.mjs run .\my-ts-repo '修复输入解析，拒绝尾随字符' --test-command $testArgv --test-setup-command $setupArgv --test-timeout-ms 30000 --invariant '不得修改公共 API'

# 五项新能力均是显式 opt-in；以下示例可按需拆开使用。
$contract = '{"id":"shape","file":"src/data.ts","expression":"makeShape()","expected":"Shape"}'
node .\cli.mjs run .\my-ts-repo '保持返回值的精确类型' --type-contract-mode operator --type-contract $contract
$smokeArgv = '["node","--test","test/public-api.test.mjs"]' # 选用在基线上已通过的测试
node .\cli.mjs run .\my-ts-repo '为公共函数建立类型假设' --type-contract-mode model --test-command $smokeArgv
node .\cli.mjs run .\my-ts-repo '比较两个候选实现的纯函数变换' --test-command $testArgv --compare-transform src/data.ts#normalize
node .\cli.mjs run .\my-ts-repo '参考目标声明的父提交历史' --test-command $testArgv --history
node .\cli.mjs run .\my-ts-repo '删除不必要的候选改动' --test-command $testArgv --minimize
node .\cli.mjs run .\my-ts-repo '审查候选改动' --test-command $testArgv --speculative-critic

# 既有可选能力：诊断 trace、变异门控、类型诊断 worker，以及受限导航预算。
node .\cli.mjs run .\my-ts-repo '修复输入解析' --test-command $testArgv --trace --mutants 8 --swarm --navigation-calls 12 --navigation-budget-bytes 16384

# bootstrap 只能作为模型假设；必须同时启用 1–100 个变异检查。
node .\cli.mjs run .\my-ts-repo '修复输入解析' --bootstrap-repro --mutants 8

# run 只产出候选补丁、证据和 id；审阅后才显式应用。
node .\cli.mjs apply .\my-ts-repo <run-id>
```

`node .\cli.mjs --help` 列出同一组选项。`--hops` 默认 1，范围 0–3；`--max-rounds` 默认 3，范围 1–5；`--budget-bytes` 默认 24576，范围 1024–65536，限制 JSON 状态帧的 UTF-8 字节数；`--test-timeout-ms` 默认 30000，范围 1000–120000。只读导航 `--navigation-calls` 默认 8，范围 0–32，`--navigation-budget-bytes` 默认 8192，范围 1024–65536。规则保存在目标仓库 `.cortex/rules.json`；`rule add` 通过 `compileRule` 从调用示例编译 AST 守卫，verifier 对照保存规则检查候选补丁。

`slice` 是离线 TypeScript 符号切片；查询可用 `path#symbol`、`path:line:column` 或符号名，坐标是从 1 开始的 TypeScript UTF-16 行列。`rename` 在磁盘上做语义重命名，可能跨文件更新引用；先提交或备份工作区修改。`diagnostics` 返回 TypeScript 编译器错误诊断。

## 三种验证模式与执行边界

### 操作员行为模式（默认）

不启用类型契约时，必须且只能选择 `--test-command '[...]'` 或 `--bootstrap-repro`。`--test-command` 是操作员提供的非空 JSON argv（最多 32 个参数、单参数最多 4096 字节、总计最多 12 KiB），由 `execFile` 以 `shell:false` 直接启动；模型不能提供命令。基线必须以可识别的 `AssertionError`、`ERR_ASSERTION` 或等价的断言期望失败退出；通过、超时、启动/加载/模块错误、无断言证据或修改工作区都不能作为 regression red。候选必须 exit 0、未超时、能启动且测试前后 Git/测试树不变，才有 red-green 行为证据。

`--test-setup-command '[...]'` 是可选的同样可信的操作员 argv，用于准备离线依赖或测试环境；它在一次性 base worktree 及每个分支/候选测试前运行，启用 `--mutants` 时也在变异候选前运行。准备失败、超时、启动失败或产生 Git 可见修改会使该路径无效，不能成为红或绿证据。测试环境过滤常见密钥、token、密码和代理变量，并设置 `npm_config_offline=true`、`GIT_TERMINAL_PROMPT=0`、`CI=1`、`CORTEX_NETWORK_DISABLED=1`；这些是意图和护栏，不是网络防火墙。

### 类型契约模式

`--type-contract-mode operator` 要求至少一个 `--type-contract '{...}'`，最多 8 个。每项必须有唯一的 `id`、仓库内已跟踪且可编辑的 TypeScript `file`、非空 `expression` 和 `expected` 类型文本（各不超过 2048 字节）。`operator` 契约标记为 `operator-authored`，先在 base 上求值；必须有至少一个有效契约不匹配（red），候选必须让全部有效契约精确匹配（green）。

`--type-contract-mode model` 不接受 `--type-contract`，由 Tier 2 根据有界声明上下文提出 1–8 项契约；期望类型标记为 `model-hypothesis`，不是独立规格。两种类型模式都不能与 `--bootstrap-repro` 或 `--mutants` 合用。可选的 `--test-command` 是公共接口冒烟测试：base 与候选都须正常退出（exit 0）且不改变工作区。它不提供基线失败证据。不指定它就不运行行为测试；类型契约、编译器、规则和完整 diff 审查仍须通过。

类型 probe 只接受一个 TypeScript 表达式和一个 TypeScript 类型文本，各自最多 4096 个字符、1200 个 AST 节点；不允许 import、三斜线引用、`@ts-*` 指令、未知符号、`process`/`globalThis`/`require`/`eval`/`fetch` 等全局，以及文件、网络、进程和动态执行成员。解析或语义诊断、越界、未知或受限表达式会返回 invalid；invalid probe 不能被当作 red 或 green。类型比较使用双向可赋值并保留字面量差异，长类型文本会截断并保留截断标记。

### 模型 bootstrap 假设

`--bootstrap-repro` 让模型只提出声明式 `{version:1,cases:[{module,export,input,expected}]}`；运行时把经过验证、只读且哈希固定的规格放在仓库外，用固定的本地 runner 执行。模型不能生成测试代码、安装命令或 runner。规格的 `source` 是 `model-generated-bootstrap`，`independentOracle:false`；Tier 2 会收到明确警告，不得把期望输出当作独立行为契约。bootstrap 必须有 `--mutants 1..100`，且只有 base 恰好是 exit 1 的输出不匹配、候选恰好 exit 0、变异报告非空且所有 mutant 都以断言证据 killed、报告未截断，并且编译器/规则/完整 diff 审查通过时才会继续。exit 2、超时、启动或加载故障均不算红或绿。最终仍必须由操作员审阅并显式 `apply`。

### 五项可选流水线能力

1. **类型契约（`--type-contract-mode`）**：上文的 `operator` 与 `model` 是两种来源明确的契约流程；它们冻结 1–8 项精确 probe，在候选上重新求值，缺少有效 base mismatch、出现 invalid 或未全部匹配时 abstain。模型类型契约不会替代操作员规格。
2. **静态变换比较（`--compare-transform file#export`）**：只对跟踪的、可编辑的非测试 TypeScript 导出做离线 AST 比较。运行时从 TypeScript 类型生成最多 256 个输入，等待 base 与两个候选快照后比较输出，报告最多 32 个 disagreement；它只提供 advisory report，不选赢家、不改变接受顺序，也不执行仓库代码。没有可用输入、导出目标不受支持、所有案例都 abstain 或候选快照不足时报告 `abstain`。
3. **父提交历史（`--history`；可用 `--no-history` 明确关闭）**：对首个相关声明在非浅层 Git 仓库执行受限的 `HEAD^`/`git log -L` 查询，最多带回 5 条记录。历史内容标记为 `untrusted`/`hypothesis`，只用于上下文，不能证明行为或授权改动；无父提交、浅历史、未跟踪/非 TS 文件、声明歧义或 Git 失败时 abstain。`--history` 与 `--no-history` 不能同时使用，默认关闭。
4. **候选最小化（`--minimize`）**：在候选已有 red-green 或类型 green、变异门控（若启用）之后，最多尝试 12 次只删减候选新增行所覆盖的可编辑 TS 语句，或在 `if`/`while`/`do`/`for`/条件表达式的 `&&`、`||`、`??` 条件中保留一侧。测试、spec、fixture、声明、导入导出、函数/类/接口/type 声明和字符串指令不会被当作删除目标。每次删除都必须严格缩小暂存 diff，并重新通过编译器、规则、原验证和变异门控；失败会回滚，不能把缩减当作正确性或优越性证明。
5. **推测性审查（`--speculative-critic`）**：编译器和规则检查通过后，立即对暂存 diff 发起逐片段审查；此时行为或类型验证、冒烟测试和变异门控的结果仍未确定。只有最终 diff 与被审查快照逐字节相同、适用门控全部通过且每个片段都获接受，才能采用这次审查。若最小化改变 diff，则必须重新审查；后续门控失败时，提前取得的接受意见无效。

## 静态 AST 比较的支持子集

`--compare-transform` 的解释器只接受具名导出的函数声明，或导出变量中的箭头/函数表达式；最多 8 个简单标识符参数，函数体必须是表达式或 block。支持字符串/数字/布尔/null/模板字面量、数组和普通对象（含有限 spread）、局部已初始化变量、`return`、`if`、block 和表达式语句；支持条件表达式、`!`/一元正负/`typeof`、`&&`/`||`/`??`、算术与比较运算、属性/元素读取，以及无副作用的 URL 构造。

可调用的内置和方法采用白名单，例如 `Number`、`String`、`Boolean`、`BigInt`、`parseInt`、`parseFloat`、`Array.isArray`、`Object.keys/values/entries`、`JSON.stringify/parse`、`Number.isFinite/isNaN/isInteger`。数组支持 `map/filter/some/every/find/includes/indexOf/slice/join/at`；字符串支持有限的大小写转换、trim、查找、切片、split 和字符串替换；`Map`/`Set` 只支持读取操作。该比较适用于同步纯函数：不能用来验证异步行为、生成器、解构参数、任意导入、赋值或外部副作用。解释器遇到不支持的 AST、方法或预算上限时跳过该输入；报告同时列出无法比较的输入数量。

类型输入生成同样是有界的：最多 256 个 case、最多 12 个参数、类型嵌套深度 8、对象最多 24 个属性。支持字面量、布尔/数字/字符串/`bigint`、`undefined`/`null`、数组/tuple、普通对象、`URL`、`Set` 和 `Map` 的有限值；`any`、`unknown`、`never`、symbol、函数、`Date`、`RegExp`、`Promise`、`WeakMap`、`WeakSet`、带方法对象或无法解析的类型会使输入生成 abstain，而不是调用仓库代码猜测输入。

## Trace、变异与类型诊断 worker

`--trace` 只接受可信 `--test-command`，对失败测试做一次诊断重跑；它在内存中的 Node 原生 TypeScript loader 中捕获有界、脱敏的聚焦函数入口参数和显式同步返回值，不支持框架/转译器专用 loader、生成器、解构参数或异步返回值。通过、超时、无聚焦事件、基础设施失败或任何工作区变化都会得到 `no-evidence`；stdout/stderr 不是值证据，trace 不是验证。

`--mutants N`（行为模式为 1–100 时启用）要求每个 mutant 明确返回 `passed` 或带 `evidence:'assertion'` 的行为断言失败；通过是 survived，编译、超时、启动、加载、无关异常、格式错误、回调异常、候选树变化或不完整报告都是 invalid。只有非空、未截断、全 killed、无 survived/invalid 且候选树未变化的报告才是 mutation gate；bootstrap 必须启用该门控，类型契约模式禁止启用。

`--swarm` 只把新鲜、限额的声明和诊断交给 Tier 1 worker。worker 只能返回一个 `replace_declaration` 提案；父流程重新绑定并运行完整 verifier。worker 不写文件、不执行命令；过期、歧义、重叠、受保护、无法重绑定或超出帧预算时失败关闭。普通动作也只允许受限 patch、语义 rename、quick fix、声明替换和安全的现存源码目录同级 `.ts` 新文件；测试、声明、配置、生成和忽略文件不在编辑范围。

## 证据、权限与接受边界

默认状态帧 `--budget-bytes 24576` 限制紧凑 JSON 的 UTF-8 字节数，而不是整条 HTTP 消息的大小。规划器看到按任务排序的顶层声明和类成员；执行器每轮重新定位声明，无法唯一定位就拒绝。Tier 1 每帧只能提出一个动作，不获得 shell 或任意命令执行权。新增编译器诊断或规则违规会阻止进入后续验证；触及保护路径、越出允许的文件范围或测试改变受检查的工作区也不能获准。

本工具没有启用 Node Permission Model，也没有 OS 级沙箱或网络隔离。`shell:false`、超时/输出上限、环境过滤、离线提示和临时 worktree 是护栏，不是安全边界；可信测试、准备命令和固定 bootstrap runner 仍以当前 OS 用户权限运行，可能访问文件或直接联网。只对信任的仓库和命令使用执行入口。请求/响应、有限源码上下文、诊断和候选证据写入目标仓库之外的用户数据目录（可用 `CORTEX_DATA_DIR` 指定且必须在仓库外）；这些数据可能敏感。失败分支清理 worktree，原工作目录不自动修改。

候选须通过编译器和规则检查、相应的行为或类型验证、已启用的变异门控，以及覆盖整个 diff 的逐片段审查。导出补丁前，运行时核对候选文件名与暂存 diff 的实际字节。`apply` 读取本地验收记录，检查目标仓库、基准提交和干净工作区，并先做 `git apply --check`；不要使用来自不可信来源或可能被改写的证据目录。审查不完整或验证失败时不会导出候选补丁；可选的历史和静态比较若证据不足只报告弃权，不决定接受或拒绝。

## API

```js
import { openKernel, frame, checkRules, compileRule } from './kernel.mjs';
import { runAgent, applyCandidate } from './runtime.mjs';

const kernel = await openKernel(repo);
const slice = await kernel.slice('src/auth.ts#verify', 2);
const diagnostics = kernel.diagnostics();
const typeProbe = kernel.evalType({ file: 'src/data.ts', expression: 'makeShape()', expected: 'Shape' });
const generatedInputs = kernel.generateInputs({ file: 'src/data.ts', symbol: 'normalize', maxCases: 256 });
const history = kernel.diffHistory({ file: 'src/data.ts', symbol: 'normalize', limit: 5 });
const state = await frame({ goal, invariants, facts, slices, deltas, budgetBytes: 24 * 1024 });
const violations = await checkRules(repo, [{ id: 'no-console', kind: 'forbid-call', callee: 'console.log' }]);
const rule = compileRule({ id: 'no-console', example: 'console.log(value)' });

const result = await runAgent({
  repo, goal, testCommand: ['node', '--test', 'test/fix.test.mjs'],
  compareTransform: 'src/data.ts#normalize', history: true,
  minimize: true, speculativeCritic: true,
});
if (result.accepted) console.log(result.id, result.patchFile); // 先审阅；需要写回时另行调用 applyCandidate(repo, result.id)
```

`runAgent` 的行为模式默认 `maxRounds=3`、`budgetBytes=24576`、`testTimeoutMs=30000`、导航 8 次/8192 字节；`trace`、`swarm`、`minimize`、`history`、`speculativeCritic`、`bootstrapRepro` 和 `typeContractMode` 默认关闭。`applyCandidate` 是独立的显式写回步骤。

## 测试

```powershell
npm test
npm run smoke
```

`npm test` 使用 Node 的 `node:fs/promises` glob 只发现项目根目录的 `*.test.mjs`，交由串行 Node test runner 执行。`npm run smoke` 仅筛选 `runtime.test.mjs` 中的 `local provider` 用例。两者不需要真实模型凭据，也不会运行历史 benchmark；测试用脚本化 provider 验证协议和流程，不代表真实模型推理。

### 单独运行历史回归

从一次性项目副本显式执行 `node .\bench\run.mjs --only ufo-trailing-slash-query --cache-dir .\bench-cache --disable-cli-probe`；选项见 `node .\bench\run.mjs --help`。首次获取固定 Git 修订可能联网；已有完整缓存时可离线复验。runner 会写入运行副本的 `bench/outcomes.json`。只复验上游断言时，请使用不含模型凭据的环境；`--disable-cli-probe` 仅关闭 CLI 探测。oracle 使用 Node `assert` 和项目固定版本的 TypeScript，不安装上游依赖、不运行其包生命周期脚本，执行仍限于可信代码。

固定案例见[清单](bench/manifest.json)；[原始记录](bench/outcomes.json)、[扩展的离线记录](bench/outcomes-expanded.json)与单独的 [OMP 补充实验](bench/supplemental-omp.json)、[复跑](bench/supplemental-omp-rerun.json)和[勘误](bench/supplemental-omp-rerun-corrigendum.json)分开保存。历史 oracle、真实服务调用和本地协议测试是不同的证据，不应合并解读。
