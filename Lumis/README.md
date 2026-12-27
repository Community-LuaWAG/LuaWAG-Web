# Lumis

这里放 LuaWAG-Web 的**增强库源码**。它们不属于运行时内容：

```text
Lumis/      增强库源码（不预载）
Projects/   游戏 / 示例工程（按 manifest 选择一个挂到 Luminosa/Project）
content/    运行时脚本（只放 Luminosa/WagLib 与 Luminosa/Lumi/Basic）
```

## 运行时边界

`content/Luminosa/` 下的目录树会原样进入 MEMFS 的 `/game/Luminosa/`。
运行时只包含：

```text
Luminosa/WagLib/
Luminosa/Lumi/Basic/
```

增强库（例如原生仓库的 `KamishibaiLib` / `WordAdvGamelib`）放在本目录的
`Lumis/<库名>/`，**不进入** `content/`，也不随 manifest 预载。需要时由项目
自己把库复制到运行时的 `Luminosa/Lumi/<库名>/`，或由后续的按项目构建流程
显式挂载。

## 当前状态

本轮（SeedGame 移植）只建立目录与边界说明；尚未移植任何增强库。
SeedGame 与 Starfall 都在 `Projects/` 下，作为卡带工程。
