---
title: InnoDB 架构与线程模型：后台任务与 IO
section: 存储引擎
order: 18
description: 从内存结构到后台线程，读懂 InnoDB 如何把页刷到磁盘。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。

上一篇我们看到，InnoDB 是默认且推荐的引擎。这篇从整体架构入手，把 InnoDB 拆成"内存结构 + 磁盘结构 + 后台线程"三块，搞清楚一个关键问题：数据是怎么在内存与磁盘之间流动的，谁负责把脏页刷回去。

## 整体架构：内存与磁盘两大块

InnoDB 的官方架构图把结构分为两大部分：内存结构（In-Memory Structures）和磁盘结构（On-Disk Structures）。

![InnoDB 整体架构：内存结构与磁盘结构](/imgs/mysql/innodb-architecture-and-threads/image-20230303222438245.png)

从 MySQL 整体分层看，InnoDB 处于存储引擎层，上接 Server 层的执行器，下接文件系统。理解这个位置，就知道为什么"存储引擎"是可插拔的——Server 层不需要关心数据具体怎么存。

![MySQL 分层架构中的存储引擎层](/imgs/mysql/innodb-architecture-and-threads/image-20230226171112985-1732957029173-1.png)

一条 SQL 从连接到执行，会依次穿过这些层：建立连接与认证 → 解析器生成语法树 → 优化器生成执行计划 → 执行器调用存储引擎接口取数。理解这条链路，就知道存储引擎在整体里的位置。

![SQL 在 MySQL 各层的执行流程](/imgs/mysql/innodb-architecture-and-threads/image-20230226180729374-1732957029173-9.png)

### 内存结构四大组件

- **Buffer Pool（缓冲池）**：最重要的一块，以页（默认 16KB）为单位缓存表数据和索引，用链表管理，减少磁盘 IO。本篇只做定位，下一篇 Buffer Pool 专门展开。
- **Change Buffer（写缓冲）**：对非唯一二级索引的修改，若目标页不在缓冲池，先把变更缓存在这里，避免立即读磁盘，等页被读取时再合并。
- **Adaptive Hash Index（自适应哈希索引）**：InnoDB 监控索引查找，若发现建哈希索引能加速，就自动为热点页建立。
- **Log Buffer（日志缓冲）**：暂存要写入 redo 日志的数据，按策略定期刷盘。

### 磁盘结构主要组件

- **Tablespaces（表空间）**：系统表空间、独立表空间、通用表空间、Undo 表空间、临时表空间等。
- **InnoDB Data Dictionary（数据字典）**：表、索引、字段的元数据。8.0 起彻底放到系统表空间，不再依赖 `.frm`。
- **Doublewrite Buffer（双写缓冲）**：页刷盘前的中转区，防止部分写导致页损坏。
- **Redo Log（重做日志）**：崩溃恢复的核心。
- **Undo Logs（撤销日志）**：事务回滚与 MVCC 的基础。

这些组件的关系在"日志与恢复"和"数据目录"两组里已经或将会详细展开，这里先建立整体印象。

## 版本演变：从 5.7 到 8.0 的结构变化

InnoDB 的磁盘结构在 5.7 → 8.0 之间发生了几次重要搬迁，理解这些变化，才能看懂不同版本数据目录里的文件差异。下图对比了新旧结构：

![InnoDB 结构演变对比](/imgs/mysql/innodb-architecture-and-threads/image-20230303223508908.png)

**MySQL 5.7 的变化**（相对更早版本）：

- Undo 日志从共享表空间 `ibdata1` 中分离出来，可以指定文件大小和数量。
- 增加临时表空间，存放临时表和临时查询结果集。
- Buffer Pool 大小支持动态修改，无需重启。

**MySQL 8.0 的变化**（相对 5.7）：

- 数据字典和 Undo 都从 `ibdata1` 彻底分离。8.0 前需要 `ibdata1` 里的字典与 `.ibd` 里的字典一致，8.0 起不再需要。
- 临时表空间可配置多个物理文件，都是 InnoDB 引擎并能建索引。
- 通用表空间支持一个表空间对应多个物理文件、容纳多张表。
- **Doublewrite Buffer 也从 `ibdata1` 分离**。8.0.30 起 redo 改由 `#innodb_redo` 目录统一管理，不再是固定的 `ib_logfile0/1`。

对照本机 8.4.13 的参数，这些演变都落到了实处：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>Variable_name	Value
datadir	D:\software\mysql-8.4.13\data\
innodb_data_file_path	ibdata1:12M:autoextend
innodb_file_per_table	ON
innodb_page_size	16384
innodb_redo_log_capacity	104857600
innodb_doublewrite	ON</code></pre>
</div>

注意 `innodb_redo_log_capacity = 104857600`（100MB）：8.0.30 起它取代了旧的 `innodb_log_file_size`，不再需要手工算文件大小和个数。这也是原稿里"默认两个 `ib_logfile`"的说法在 8.4 上已经不成立的原因。

## 后台线程模型

InnoDB 是多线程的，不同线程各司其职。原稿给出的线程模型图如下：

![InnoDB 线程模型](/imgs/mysql/innodb-architecture-and-threads/image-20230303224205877.png)

### IO Thread

InnoDB 大量使用异步 IO（AIO）处理读写。早期版本有 4 个 IO Thread（write/read/insert buffer/log），后来 read 和 write 各扩展到 4 个，加 insert buffer 与 log 各 1 个，共 10 个：

- **read thread**（4 个）：把数据从磁盘读到缓冲池页。
- **write thread**（4 个）：把脏页刷回磁盘。
- **log thread**（1 个）：把日志缓冲刷到磁盘。
- **insert buffer thread**（1 个）：把写缓冲内容刷到磁盘。

对应的可调参数是 `innodb_read_io_threads` 和 `innodb_write_io_threads`。

### Purge Thread

事务提交后，不再需要的 Undo 日志由 Purge Thread 回收（清理已分配的 undo 页）。它由 `innodb_purge_threads` 控制，本机 8.4 默认 4 个：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>Variable_name	Value
innodb_purge_threads	4
innodb_page_cleaners	1</code></pre>
</div>

### Page Cleaner Thread

负责把脏数据刷到磁盘。脏页刷盘后，对应的 redo 日志就可以被覆盖，既同步了数据，又让 redo 能循环使用。它通常会调用 write thread 来完成实际的写操作。由 `innodb_page_cleaners` 控制，本机默认 1 个。

### Master Thread：8.4 的重要修正

原稿花大量篇幅描述 Master Thread 的"每 1 秒 / 每 10 秒"循环：刷新日志缓冲、合并写缓冲、刷新脏页、回收 undo 页等。**这套描述对应的是 InnoDB 1.0/1.1 时代的老实现，在 8.4 上已经过时。**

从 MySQL 5.6 开始，Master Thread 就被逐步拆分和减负：脏页刷新交给独立的 Page Cleaner Thread，undo 回收交给 Purge Thread，日志刷新的职责也被细化。到了 8.x，Master Thread 更多承担协调角色，原来那个"1 秒/10 秒定时循环"的精确描述已经不再适用于 InnoDB 的调度逻辑。因此本篇不照搬这套过时细节，而是强调结果：刷脏、回收、刷日志这些工作由专门的后台线程并行完成。

如果想观察真实线程，可以查 `performance_schema.threads`：

```sql
SELECT NAME, TYPE FROM performance_schema.threads
WHERE NAME LIKE 'innodb%';
```

## 一次写入的完整链路

把上面的组件串起来，一次典型的 UPDATE 是这样走的：

1. 执行器调用 InnoDB 接口，定位要修改的页。
2. 若页在 Buffer Pool，直接改；若不在，先从磁盘读入缓冲池（Change Buffer 场景则先记变更）。
3. 修改前把旧值记入 Undo Log，用于回滚和 MVCC。
4. 把修改写成 Redo Log，先进入 Log Buffer，再按 `innodb_flush_log_at_trx_commit` 策略刷盘。
5. 内存中的页变成脏页，由 Page Cleaner Thread 在合适时机刷回磁盘，刷盘前经过 Doublewrite Buffer 保证页完整。

这条链路里，Undo/Redo 保证事务与崩溃恢复（见"日志与恢复"组），Buffer Pool 决定性能（下一篇展开），双写缓冲和后台线程保证数据安全可靠地落盘。

## 小结

- InnoDB 架构 = 内存结构（Buffer Pool、Change Buffer、Adaptive Hash Index、Log Buffer）+ 磁盘结构（表空间、数据字典、双写、Redo、Undo）+ 后台线程。
- 8.0 起数据字典、Undo、Doublewrite 陆续从 `ibdata1` 分离；8.0.30 起 redo 用 `innodb_redo_log_capacity` 和 `#innodb_redo` 目录管理，取代 `ib_logfile0/1`。
- 后台线程各司其职：IO Thread 读写，Purge Thread 回收 undo，Page Cleaner Thread 刷脏，Master Thread 做协调。
- 原稿的"Master Thread 1 秒/10 秒循环"属于老版本实现，8.4 已不适用，刷脏等工作由专门线程并行完成。

下一篇拆解 InnoDB 的存储层级——表空间、段、区、页、行，以及四种行格式的差异。
