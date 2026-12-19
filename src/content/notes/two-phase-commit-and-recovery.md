---
title: 两阶段提交与崩溃恢复：Redo 与 Binlog 怎么对上
section: 日志与恢复
order: 39
description: 用两阶段提交解释 Redo 与 Binlog 的一致性边界。
published: false
---

本文基于 **MySQL 8.4 LTS**，与 5.7 的差异单独标注。

redo log 保证已提交事务的修改能恢复，binlog 用于复制和数据恢复。它们是两个独立生成的日志，写入时机也不同：redo log 在事务执行过程中不断写，binlog 只在事务提交时一次写入。如果只写了一份就崩溃，两份日志记录的逻辑就会不一致——这正是两阶段提交要解决的问题。这一篇是整组最难、也最容易被面试问到的一节。

## 问题：两份日志写岔了会怎样

以一条 UPDATE 为例，把 `id=2` 的 `c` 从 0 改成 1：

```sql
UPDATE T SET c=1 WHERE id=2;
```

由于 redo 和 binlog 写入时机不同，如果写完 redo log 后、写 binlog 期间发生崩溃，会怎样？

![redo 与 binlog 写入时机不同](/imgs/mysql/two-phase-commit-and-recovery/image-20241205231020463.png)

![写完 redo 后 binlog 写期间异常](/imgs/mysql/two-phase-commit-and-recovery/image-20241205231048982.png)

此时 binlog 里没有这次修改记录。于是：

- **用 binlog 恢复数据时**（比如做主从复制或按 binlog 恢复备份），这次更新没有被重放，恢复出来的 `c` 还是 0；
- **原库用 redo log 恢复**，这次更新被重做，`c` 变成 1。

最终结果就是主从不一致、恢复出的库和原库不一致。

![两份日志不一致的后果](/imgs/mysql/two-phase-commit-and-recovery/image-20241205231111951.png)

根源在于：redo 和 binlog 是"两次独立的写"，任何一次写完后崩溃，都可能造成一份有一份没有。要保证一致性，就得让这两次写具备原子性——要么都成功，要么都不算。

## 两阶段提交

InnoDB 的办法是把 redo log 的写入拆成两步：**prepare（准备）**和 **commit（提交）**，中间插入 binlog 的写入，这就是**两阶段提交（2PC, Two-Phase Commit）**。完整的提交流程是：

1. redo log 写入，标记为 **prepare** 状态；
2. binlog 写入；
3. redo log 标记为 **commit** 状态，事务提交完成。

![两阶段提交流程](/imgs/mysql/two-phase-commit-and-recovery/image-20241205231130956.png)

关键是第 3 步的 commit 标记。有了它，崩溃恢复时就能根据 redo 的状态和 binlog 是否完整做出正确判断。下面分两种崩溃时机看。

### 场景一：写 binlog 时崩溃

如果在第 1 步之后、第 2 步写 binlog 期间崩溃：redo 处于 prepare 状态，binlog 还没写完整。恢复时发现 redo 是 prepare，且**找不到对应的 binlog 事件**，说明 binlog 没写成，这次事务不该生效——**回滚事务**。

![写 binlog 时崩溃则回滚](/imgs/mysql/two-phase-commit-and-recovery/image-20241205231147614.png)

这样处理后，原库回滚到 `c=0`，binlog 里也没有这次更新，主从两边一致。

### 场景二：redo 标 commit 时崩溃

如果在第 3 步标记 commit 期间崩溃，此时 redo 其实还是 prepare 状态，但 binlog 已经写完整了。恢复时会怎么处理？

![redo commit 阶段崩溃](/imgs/mysql/two-phase-commit-and-recovery/image-20241205231202107.png)

**不会回滚**。恢复逻辑发现 redo 虽然是 prepare，但能通过事务 ID 找到对应的、完整的 binlog 事件，于是判定这个事务实际已经提交——**重新提交事务**，把 redo 的 commit 标记补上。这样原库 `c=1`，binlog 里也有这次更新，两边一致。

判断的核心规则可以归纳成一句：**以 binlog 是否完整写入为准**。

| 崩溃时 redo 状态 | binlog 是否完整 | 恢复动作 |
|---|---|---|
| prepare | 否（没有对应事件或事件不完整） | 回滚 |
| prepare（尚未标记 commit） | 是（能通过 Xid 找到完整事务） | 重新提交 |
| commit | 是 | 事务已生效，无需处理 |

这里的关联键是 **Xid**：从实测的 binlog 输出能看到每个事务的提交事件是 `Xid = 225` 这样的记录，redo log 里也保存了同一个 Xid，恢复时靠它把两份日志对上。

## 崩溃恢复的完整链路

把前面几篇串起来，一次崩溃恢复大致是这样：

1. **重做（redo）**：读取 redo log，把已提交事务（含处于 prepare 但 binlog 完整的）的修改重放到数据页，让数据回到崩溃前的状态。这一步是物理级别的，快。
2. **回滚（undo）**：对未提交的事务（prepare 但 binlog 不完整，或压根没进提交流程），用 undo log 做逻辑回滚，撤销它们的修改。
3. **purge**：把回滚完成、不再被任何事务需要的 undo log 和数据行清理掉。

过程会把两阶段提交里悬而未决的 prepare 事务全部定论——要么补提交，要么回滚，最终 redo 与 binlog 严格一致。

## 与参数的关系

崩溃恢复的一致性建立在刷盘参数可靠的基础上：

- `innodb_flush_log_at_trx_commit=1`（默认）：保证事务提交时 redo 真的落盘；
- `sync_binlog=1`（本机两版默认）：保证事务提交时 binlog 真的落盘。

这两个都设为 1 时，才是常说的"双 1"配置，崩溃恢复才能保证已提交事务不丢、且两份日志一致。若把其中任何一个调成 0 或 N，就可能丢事务或产生不一致——这正是上一篇和 redo 篇强调的取舍。

> 补一个 8.4 的演进：从 MySQL 8.0 起用 **原子写 binlog + Xid** 等机制持续优化崩溃恢复路径，两阶段提交的基本思想（prepare → 写 binlog → commit、以 binlog 为准）没变。版本差异主要体现在内部实现和复制特性上，判断规则本身从 5.7 到 8.4 是一致的。

## 本篇小结

- redo 与 binlog 写入时机不同，各写一份时崩溃会造成主从/恢复不一致。
- 两阶段提交把 redo 写入拆成 prepare 和 commit，中间写 binlog。
- 恢复规则以 binlog 是否完整为准：binlog 没写成则回滚，binlog 完整则补提交。
- 靠 Xid 把 redo 与 binlog 关联起来，实测 binlog 里的 `Xid = 225` 就是提交事件。
- "双 1"（`innodb_flush_log_at_trx_commit=1` + `sync_binlog=1`）是数据安全的基线。

Redo、Undo、Binlog 这三份核心日志和它们之间的协作都讲完了。最后一篇收尾，看几份不在事务主链路上的服务器日志：错误日志、通用查询日志和中继日志。
