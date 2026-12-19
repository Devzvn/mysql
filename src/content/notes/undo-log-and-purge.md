---
title: Undo Log：版本链、回滚与 Purge
section: 日志与恢复
order: 37
description: 沿着 Undo Log 看回滚、MVCC 与 purge 的协作。
published: false
---

本文基于 **MySQL 8.4 LTS** 的 InnoDB，与 5.7 的差异单独标注；文中实测输出来自本机 8.4.13（端口 3307）与 5.7.44（端口 3308）。

上一篇的 redo log 保证"已提交的修改不丢"，这一篇的 undo log 负责另一半:**事务回滚时把数据逻辑地恢复到修改前，并为 MVCC 的快照读提供旧版本**。MVCC 篇已经讲过版本链如何支撑可见性判断，这里聚焦 undo log 本身——它怎么存、有哪些类型、什么时候能被删除。先厘清一个常见误解：undo log 不是 redo log 的逆过程。redo 记录物理的页变化，undo 记录逻辑的反向操作；两者服务的目标不同。

## Undo Log 是什么

事务要保证原子性：要么全部完成，要么什么也不做。但事务执行到一半可能遇到错误、断电，或者用户手动 ROLLBACK。这时必须把数据改回去，这个"留一手"的机制就是 undo log。改动一条记录前，先记下回滚所需的信息：

- **INSERT**：记下主键，回滚时按主键删除这条记录（每个 INSERT 对应一个反向 DELETE）。
- **DELETE**：记下整行的旧内容，回滚时把这一行插回去（每个 DELETE 对应一个 INSERT）。
- **UPDATE**：记下修改前的旧值，回滚时执行一个相反的 UPDATE 把旧值放回去。

由于 SELECT 不修改记录，查询时不需要写 undo log。另外要注意 **undo log 本身也会产生 redo log**——undo 页的修改同样需要持久性保护。

## Undo 的两个作用

### 作用一：回滚数据

undo 是**逻辑日志**，它把数据库"逻辑地"恢复到原来的样子，而不是物理地还原每个字节。这一点很关键：回滚后，数据结构和页本身可能与事务开始前大不相同（比如事务中新分配的页不会因回滚而消失）。

为什么不直接把页恢复到事务开始时的状态？因为并发环境下，同一个页里可能同时有几十个事务在改各自的记录。把一个页整体回滚会影响其他事务正在进行的工作。所以 undo 只撤销本事务对具体记录的影响，按记录粒度做逻辑回滚。

### 作用二：MVCC

MVCC 篇讲过，行记录里有 `DB_TRX_ID`（最后修改它的事务 ID）和 `DB_ROLL_PTR`（回滚指针），指针指向 undo log 中的旧版本，多个版本串成版本链。当一行正被其他事务占用时，当前事务可以顺着 undo log 读到之前的版本，实现非锁定的一致性读。

![undo 支撑快照读](/imgs/mysql/undo-log-and-purge/image-20241203230214712.png)

对 MVCC 而言，undo log 保存的是"未提交之前的版本数据"，供其他事务做快照读。但这也意味着：**只要还有事务可能需要某个旧版本，对应的 undo log 就不能删**——这正是后面 purge 机制要解决的问题。

## Undo 的存储结构

### 回滚段与 undo 页

InnoDB 用**回滚段（rollback segment）**管理 undo log。每个回滚段记录 1024 个 undo log segment，每个 segment 里申请 undo 页来写日志。

历史演变：

- InnoDB 1.1 之前只有一个回滚段，同时在线事务上限 1024。
- 从 1.1 起支持最多 128 个回滚段，事务上限提高到 128 × 1024。

回滚段数量由 `innodb_rollback_segments` 控制，本机两版都是 128：

```sql
SHOW VARIABLES LIKE 'innodb_rollback_segments';
-- 8.4.13 与 5.7.44 均为 128
```

> 原稿提到的 `innodb_undo_logs` 参数在 **MySQL 8.0.2 已被移除**，8.4 上执行会报未知变量；不要再按旧资料用它。

![回滚段参数](/imgs/mysql/undo-log-and-purge/image-20241208233344962.png)

![回滚段结构](/imgs/mysql/undo-log-and-purge/image-20241208233412111.png)

### undo 表空间

早期所有回滚段都存在共享表空间 ibdata 中。从 InnoDB 1.2 起可以通过参数把 rollback segment 放到独立表空间：

- `innodb_undo_directory`：undo 文件所在路径，`./` 表示数据目录。
- `innodb_undo_tablespaces`：undo 表空间的数量。

本机两版差异明显：

```sql
SHOW VARIABLES LIKE 'innodb_undo%';
-- 8.4.13: innodb_undo_tablespaces = 2, innodb_undo_directory = .\,
--          innodb_undo_log_truncate = ON,  innodb_max_undo_log_size = 1 GB
-- 5.7.44: innodb_undo_tablespaces = 0, innodb_undo_directory = .\,
--          innodb_undo_log_truncate = OFF, innodb_max_undo_log_size = 1 GB
```

8.4 默认拆出两个独立 undo 表空间，磁盘上是 `undo_001`、`undo_002` 两个文件（本机各 16 MB），且默认开启自动截断；5.7 默认还是 0（放在共享表空间）、自动截断关闭。这是两版在 undo 管理上的重要差别。

![undo 相关参数](/imgs/mysql/undo-log-and-purge/image-20241208233441828.png)

![undo 表空间参数](/imgs/mysql/undo-log-and-purge/image-20241208233512703.png)

### undo 页的重用

如果每个事务都独占一个 16 KB 的 undo 页，开销会非常惊人：假设每秒 1000 个事务，1 秒就要 1000 个页约 16 MB，1 分钟约 1 GB。所以 undo 页被设计成**可重用**的：

- 事务提交时不立即删除 undo 页，而是把 undo log 放进链表；
- 判断该页使用空间是否小于 3/4，小于则可复用，后续事务的 undo log 接着写在后面；
- 由于 undo log 离散分布，清理对应磁盘空间的效率不高。

因为可复用，一个 undo 页里可能混杂着多个事务的日志，所以事务提交后不能立刻删页——要等其他事务不再需要其中的旧版本。

### 回滚段里的数据分类

回滚段中的数据按事务状态分三类：

1. **未提交的回滚数据**：关联事务还没提交，可能被一致性读用到，不能被覆盖。
2. **已提交但未过期的回滚数据**：事务已提交，但还在 `innodb_undo_log_truncate` / retention 的保持窗口内。
3. **已提交且过期的数据**：超过保持时间，回滚段空间不足时优先覆盖这类。

## Undo 的类型

按产生的操作分两类，区别在于提交后能否立刻删除：

| 类型 | 来源 | 提交后处理 |
|---|---|---|
| **insert undo log** | INSERT | INSERT 的记录只对事务自身可见，提交后可直接删除，不需要 purge |
| **update undo log** | UPDATE、DELETE | 可能要供 MVCC 快照读使用，提交后放入链表，等 purge 线程删除 |

## undo log 的生命周期

### 一次 undo + redo 协作过程

假设 A=1、B=2，把 A 改成 3、B 改成 4，简化流程：

```text
start transaction
记录 A=1 到 undo log;  update A=3;  记录 A=3 到 redo log
记录 B=2 到 undo log;  update B=4;  记录 B=4 到 redo log
将 redo log 刷新到磁盘
commit
```

- 前几步宕机、事务未提交：磁盘数据不受影响，恢复时回滚。
- redo 已持久化但还没 commit 时宕机：恢复时可选择回滚或继续提交。
- commit 之后宕机、脏页还没刷回：靠 redo log 把数据刷回磁盘。

只有 Buffer Pool 时，一旦宕机内存修改全丢且无从恢复；加入 redo 和 undo 后，更新前先把旧状态写进 undo，更新产生的物理变化写进 redo，两者配合才同时满足原子性和持久性。

![只有 Buffer Pool 的流程](/imgs/mysql/undo-log-and-purge/image-20241203232158213.png)

![加入 redo 与 undo 后](/imgs/mysql/undo-log-and-purge/image-20241203232529168.png)

### 详细生成过程与版本链

InnoDB 每行记录除了数据本身，还有几个隐藏列：

- `DB_ROW_ID`：没有显式主键且无唯一索引时，InnoDB 自动加的隐藏主键。
- `DB_TRX_ID`：最后修改该记录的事务 ID。
- `DB_ROLL_PTR`：回滚指针，指向 undo log。

![行记录的隐藏列](/imgs/mysql/undo-log-and-purge/image-20241203232310546.png)

**INSERT 时**：生成一条 insert undo log，记录的回滚指针指向它。回滚时按主键直接删除。

![INSERT 的 undo](/imgs/mysql/undo-log-and-purge/image-20241203232325989.png)

**UPDATE（不改主键）时**：把旧记录写入新的 undo log，回滚指针指向新 undo log，新 undo log 再指向更早的 undo log，形成链。

![UPDATE 的 undo](/imgs/mysql/undo-log-and-purge/image-20241203232336038.png)

**UPDATE（改主键）时**：先把原记录打上 `delete mark`（并非真正删除），再插入新记录，新记录也产生 undo log，序号递增。

![改主键的 undo](/imgs/mysql/undo-log-and-purge/image-20241203232358527.png)

每次变更都产生一条 undo log，序号递增。回滚时按序号依次向前倒推，就能找回原始数据。以改主键的例子为例，ROLLBACK 的顺序是：

1. 用 undo no=3 删除 id=2 的新记录；
2. 用 undo no=2 把 id=1 记录的 delete mark 还原为 0；
3. 用 undo no=1 把 id=1 的 name 还原成 Tom；
4. 用 undo no=0 删除 id=1 这条（最初 INSERT 产生的）记录。

## Purge：undo 何时才能删除

事务提交后不能马上删 undo log 及其所在的页，因为可能还有其他事务需要借它读取旧版本。提交时 InnoDB 做两件事：把 undo log 放入链表供后续 purge；判断所在的页能否复用。

最终能否删除由 **purge 线程**判断。purge 有两个职责：

- **清理 undo 页**：删除不再被任何事务需要的 undo log；
- **清理带删除标记的数据行**：InnoDB 的 DELETE 并不是真的删行，只是打上 `Delete Bit`（delete mark）做"假删除"，真正移除由 purge 后台线程完成。

判断的依据是系统里最早的那个"仍活跃事务"——早于它之前提交的旧版本才安全可回收。这也是为什么长事务很危险：一个长时间不提交的事务会拖住 purge，让 undo log 无法回收，undo 表空间持续膨胀。

8.4 默认 `innodb_undo_log_truncate=ON`，当单个 undo 表空间超过 `innodb_max_undo_log_size`（默认 1 GB）时，purge 协调线程会发起 truncate 收缩；5.7 默认 OFF，undo 文件往往只增不减。

## 本篇小结

![undo 小结](/imgs/mysql/undo-log-and-purge/image-20241203232548575.png)

- **定位**：逻辑日志，保证原子性（回滚）并支撑 MVCC 快照读；不是 redo 的逆过程。
- **存储**：回滚段（默认 128 个）管理 undo log segment 与 undo 页，页可复用；8.4 默认两个独立 undo 表空间并开启自动截断，5.7 默认放在共享表空间、截断关闭。
- **类型**：insert undo log 提交后可直接删；update undo log 要等 purge。
- **生命周期**：更新前写 undo、同时产生 redo；旧版本串成链，回滚按序号倒推。
- **回收**：purge 线程清理不再需要的 undo 页和带删除标记的行；长事务会拖住 purge，导致 undo 膨胀。

到这里，redo（持久性）、undo（原子性与 MVCC）都讲完了。但 MySQL 还有一份 Server 层的日志 binlog，它和 redo 如何对上，是崩溃恢复一致性的关键——接下来两篇讲 binlog 和两阶段提交。
