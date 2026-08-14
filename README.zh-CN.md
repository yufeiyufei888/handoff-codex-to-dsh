# Codex → DeepSeek Harness 项目续作 Skill

`handoff-codex-to-dsh` 用于把 Codex 中尚未完成的项目，交接给官方 DeepSeek Harness 的新会话继续开发。

它不是把 Codex 的隐藏状态或 DSH 私有会话数据库强行转换，而是生成一个可验证的项目交接包：当前代码和 Git 状态、任务证据、决策与延期、项目规则、可移植 Skills、环境要求、验收计划，以及经过脱敏的对话摘要。DSH 会先通过 Gate 核验，再从首个依赖满足且未延期的任务继续。

## 适用项目

- 网页和 Node/Vite/Next 项目
- Android/Gradle、Flutter
- Python、Rust、Go、C/C++、.NET
- MATLAB/Simulink、嵌入式工程
- Monorepo、多组件仓库
- 有 Git 或没有 Git 的普通项目

未知项目不会虚构构建命令，而是退回通用文件/静态检查并记录限制。

## 核心能力

- 同机直接使用原工作树；不复制代码，也不允许 Codex 与 DSH 同时写同一目录。
- 跨机器导出 portable 包，恢复时只允许写入新的空目录。
- 精确保存 Git HEAD、branch、staged/unstaged、rename、delete、untracked 以及 CRLF/LF 字节差异。
- 从 Codex JSONL 选择明确会话，冻结到最后一行完整记录，并递归记录可识别的子会话。
- 任务状态严格限定为 `DONE`、`PARTIALLY_DONE`、`NOT_DONE`、`DEFERRED`、`BLOCKED`。
- 每个任务必须有文件、Git、命令结果或对话位置证据；计划文字不能单独证明完成。
- 识别项目 `AGENTS.md`、当前项目事实、长期规范和实际引用的 Skills，并输出兼容性分类。
- 在 DSH 修改前检查完整性、路径、项目恢复、工作树、规则/记忆、Skills、环境、状态、授权和下一任务 Gate。
- `DEFERRED` 和 out-of-scope 工作保持冻结，不因“继续项目”自动重启。

## 安全边界

- 不写入 DeepSeek Harness 私有会话数据库，不伪造原生历史会话迁移。
- 完整原始 Codex JSONL 只保存在源机私有归档；跨机器包只带脱敏摘要和非秘密元数据。
- `.env`、Token、API Key、证书、Cookie、登录态和凭据不会进入 portable 包。
- 外部 symlink、绝对路径、路径穿越、Windows 保留名、大小写冲突和未归类运行必需文件会被阻断或明确列入限制。
- 旧的授权只是证据，不会带走登录身份、沙箱权限、推送/部署许可或当前 DSH 审批。

## 安装到 Codex

Skill 位于 `skills/handoff-codex-to-dsh`。在任意 PowerShell 目录运行：

```powershell
py -3 "$env:USERPROFILE\.codex\skills\.system\skill-installer\scripts\install-skill-from-github.py" `
  --repo yufeiyufei888/handoff-codex-to-dsh `
  --path skills/handoff-codex-to-dsh
```

也可以手动把该目录复制到 Codex 用户 Skills 目录。Skill 只依赖 Node.js 标准库，不增加 npm 依赖。

## 在 Codex 中导出

显式调用：

```text
$handoff-codex-to-dsh
把当前未完成项目移交给 DeepSeek Harness，生成并验证交接。
```

跨机器迁移时：

```text
$handoff-codex-to-dsh
把当前项目导出成 portable 交接包，供 DeepSeek Harness 在另一台机器恢复。
```

也可以使用“把这个 Codex 项目移交给 DeepSeek Harness”“生成 DSH 项目续作交接”“恢复这个项目”等自然语言触发。

## 在 DeepSeek Harness 中接手

1. 选择原工作树，或把 portable 包恢复到新的空目录。
2. 确认 `handoff-codex-to-dsh` 位于项目或用户的 `.agents/skills` 中并可发现。
3. 在 DSH 新会话发送：`继续这个项目`。
4. Skill 运行 `resume-check`，先报告来源、Git 状态、完整性、规则、Skills、环境、任务和 Gate。
5. 全部必需 Gate 通过后，在同一轮开始首个未完成且未延期的任务，并执行最小相关验证。

DSH Web UI 仍要求用户提交这一条消息；因此可靠上限是“一句话续作”，不是打开页面后零提示自动执行。

## CLI 接口

```text
node <skill-root>/scripts/handoff.mjs inspect       --project <path>
node <skill-root>/scripts/handoff.mjs export        --project <path> [options]
node <skill-root>/scripts/handoff.mjs verify        --bundle <handoff-dir>
node <skill-root>/scripts/handoff.mjs restore       --bundle <portable-dir> --dest <new-dir> [--apply]
node <skill-root>/scripts/handoff.mjs resume-check  --project <path> [options]
```

- `inspect`：只读定位项目、Codex 会话、组件和可迁移内容。
- `export`：生成 `same-machine` 或 `portable` 交接。
- `verify`：校验 manifest、锁文件、哈希和 payload 集合。
- `restore`：默认 dry-run；只有 `--apply` 才恢复到新的空目录。
- `resume-check`：在 DSH 修改前执行接收端 Gate，并输出下一任务。

详细协议和字段位于 `skills/handoff-codex-to-dsh/references/`。

## 验证

在仓库根目录运行：

```powershell
node --test skills/handoff-codex-to-dsh/scripts/tests/*.test.mjs
```

测试覆盖非 Git/Git 往返、脏工作树和字节级恢复、会话截止点与子会话、秘密脱敏、manifest 篡改、路径安全、保留名和大小写冲突、submodule/LFS 阻断、项目组件探测、延期任务冻结、精确授权、DSH 版本漂移和 Windows 命令执行。GitHub Actions 会在 Node 22 与 Node 24 上重复执行。

## 当前状态

协议和 CLI v1 已实现并通过本地及 GitHub Actions 验证。DeepSeek Harness 仍处于 Developer Preview；DSH 版本、MCP 配置或权限策略变化后，应重新执行接收端兼容性核验。

当前仓库未添加开源许可证；在添加许可证前，请按 `yufeiyufei888` 的保留权利处理源码。

