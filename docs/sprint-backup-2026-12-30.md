# 2026-12-30 冲刺备份与回退

- 备份时间为 2026-12-30（新加坡时间）。
- 备份前源分支为 `main`，基线 SHA 为 `e108a0a49f387bb37134638eb7176cb6ab4a8008`。
- 隔离工作区初始分支为 `rdshoep/sub2api-up-20261230`，HEAD 与本地 `main`、`origin/main` 一致。`git status --short` 无输出，工作区干净。
- 备份分支为 `backup/pre-sprint-20261230`，探索分支为 `explore/20261230-extension-upgrade`。两者均从上述基线创建，未切换或改动主工作区的 `main`。

## 一键回退

在干净的隔离工作区中执行以下命令即可查看冲刺前版本。探索分支保留全部新提交。

```sh
git checkout backup/pre-sprint-20261230
```
