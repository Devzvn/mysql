---
title: Redo Log：WAL、环形写入与 Checkpoint
section: 日志与恢复
order: 36
description: 理解重做日志如何把随机写变成顺序写并支撑崩溃恢复。
published: false
---

本文基于 **MySQL 8.4 LTS** 的 InnoDB，与 5.7 的差异单独标注；文中实测输出来自本机 8.4.13（端口 3307）与 5.7.44（端口 3308）。

事务的四种特性里，隔离性由锁实现，原子性、一致性和持久性则靠 redo log 与 undo log 共同保证。这一篇讲 redo log——InnoDB 用它把"改了哪些页"记下来，支撑崩溃后的恢复；下一篇讲 undo log，负责回滚和多版本读。先记住两者的分工：**redo 是物理日志，保证持久性；undo 是逻辑日志，保证原子性并支撑 MVCC**。它们不是互逆关系。

## 为什么需要 Redo Log

InnoDB 以**页**为单位管理存储空间，默认一页 16 KB。访问数据前先要把磁盘上的页读进内存的 Buffer Pool，所有修改都先在内存里完成，脏页再由后台线程按一定频率刷回磁盘。这个机制带来一个直接矛盾：

- checkpoint 不是每次变更都触发，而是后台线程隔一段时间处理。假如事务提交后只改了内存、还没刷盘就宕机，这部分数据就丢了。
- 但事务的持久性要求：已提交的事务，即使系统崩溃，修改也不能丢。

一个直觉的做法是每次提交前把事务改过的所有页都刷回磁盘。但这条路走不通：

- **修改量和刷盘量严重不成比例。** 只改了某个页里的一个字节，却要把整个 16 KB 的页写回磁盘。
- **随机 IO 太慢。** 一个事务可能改多个页，这些页在磁盘上往往不相邻，刷盘就是大量随机 IO，机械盘上尤其慢。

于是 InnoDB 用了 WAL（Write-Ahead Logging，预写日志）技术：**先写日志，再写磁盘，日志写成功才算事务提交成功**。我们不急着把整个页刷回去，只记录"哪个表空间的第几页、偏移多少处、改成了什么值"。这样一次随机写就变成了一条顺序追加的小记录。宕机后数据页没刷盘也不要紧，重启时按 redo log 重做一遍即可。这就是 redo log 保证持久性的原理。

![WAL 先写日志再写磁盘](/imgs/mysql/redo-log/image-20220710202517977.png)

redo log 有两个特点：一是**顺序写**，事务执行中每条语句产生的日志按产生顺序追加，比随机 IO 快得多；二是**在事务执行过程中不断记录**——注意这和 binlog 不同，binlog 在事务提交时才一次性写入。

## Redo 的组成

redo log 分两部分：内存里的 **redo log buffer**（易失）和磁盘上的 **redo log file**（持久）。

### redo log buffer

服务器启动时会向操作系统申请一大块连续内存作为 redo log buffer，内部划成若干个 `redo log block`，每个 block 512 字节。

![redo log block 组成](/imgs/mysql/redo-log/image-20220710204114543.png)

buffer 大小由 `innodb_log_buffer_size` 控制。本机的实际值：

```sql
SHOW VARIABLES LIKE 'innodb_log_buffer_size';
```

MySQL 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>innodb_log_buffer_size = 67108864    -- 64 MB</code></pre>
</div>

MySQL 5.7.44：

<div class="run-result">
<p>运行结果</p>
<pre><code>innodb_log_buffer_size = 16777216    -- 16 MB</code></pre>
</div>

原稿和一些旧资料说默认值是 16M，那是 5.7 及早期 8.0 的情况；从 8.0.30 起默认值已提高到 64M，本机 8.4.13 实测正是 64M。buffer 不必设得过大，它每隔 1 秒就会被后台线程刷盘，几十 MB 通常足够。

### redo log file 与版本变化

磁盘上的 redo log file 也经历过一次重要变化：

- **8.0.30 之前**：由 `innodb_log_file_size`（单文件大小，默认 48M）和 `innodb_log_files_in_group`（文件个数，默认 2）控制，磁盘上就是 `ib_logfile0`、`ib_logfile1` 两个文件。本机 5.7.44 实测正是 `48M × 2`。
- **8.0.30 起**：引入 `innodb_redo_log_capacity` 统一控制 redo 总容量（默认 100MB，最大 128GB），取代上面两个变量；磁盘上改为 `#innodb_redo` 目录里固定 **32 个** `#ib_redo*` 文件，总容量除以 32 就是每个文件的大小。旧的 `innodb_log_file_size` 和 `innodb_log_files_in_group` 已弃用。

本机两版的实测对照。MySQL 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>innodb_redo_log_capacity = 104857600    -- 100 MB</code></pre>
</div>

MySQL 5.7.44：

<div class="run-result">
<p>运行结果</p>
<pre><code>innodb_log_file_size     = 50331648      -- 48 MB
innodb_log_files_in_group = 2</code></pre>
</div>

8.4 的数据目录里，`#innodb_redo` 下正好 32 个文件（`#ib_redo5`、`#ib_redo6` 是普通文件，其余带 `_tmp` 后缀表示尚无 redo 数据），每个约 3.2 MB，合计 100 MB。

![8.0.30 之前的 ib_logfile](/imgs/mysql/redo-log/image-20241208232208104.png)

![redo log file](/imgs/mysql/redo-log/image-20241208232300073.png)

## 写入机制：环形缓冲与 Checkpoint

redo log file 的空间是**固定大小、循环使用**的。日志从第一个文件开始顺序写，写满最后一个文件后回到开头覆盖写。

![redo log 循环写入](/imgs/mysql/redo-log/image-20230303225554809.png)

文件里有两个关键位置：

- `write pos`：当前写入位置，一边写一边后移，写到末尾就回到开头；
- `checkpoint`：当前要擦除的位置，同样循环后移。擦除前必须先把对应的脏页刷到数据文件，保证日志里的内容已经"兑现"到磁盘。

两者之间是还空着的可写区域。如果 `write pos` 追上了 `checkpoint`，说明日志写满了，此时数据库必须暂停更新，先把一部分脏页刷盘、把 checkpoint 往前推，腾出空间才能继续。这就是 checkpoint 的意义——**它决定了哪些 redo 日志可以安全覆盖**。

![日志文件组循环写](/imgs/mysql/redo-log/image-20220711152242300.png)

![checkpoint 推进](/imgs/mysql/redo-log/image-20220711152631108.png)

![write pos 追上 checkpoint](/imgs/mysql/redo-log/image-20220711152802294.png)

需要注意：innodb_redo_log_capacity 设得越大，能容纳的未刷盘脏页越多，缓冲能力越强；但设得过大也会让崩溃恢复时要重放的日志变多，恢复时间变长。它需要根据写入负载权衡，并非越大越好。

## redo log 的刷盘策略

redo log 写入不是直接落盘，而是先写 buffer，再按一定频率刷到 redo log file。这里还有一层细节：从 buffer 刷到 file，中间先进入操作系统的**文件系统缓存（page cache）**，真正的落盘由系统决定。如果只写到 page cache 就宕机，数据仍会丢。

![redo log 写入链路](/imgs/mysql/redo-log/image-20220710205015302.png)

`innodb_flush_log_at_trx_commit` 控制事务提交时如何刷盘，三个取值的含义：

| 取值 | 提交时行为 | 安全性与性能 |
|---|---|---|
| `1`（默认） | buffer → page cache → **fsync 落盘**，每次提交都同步 | 最安全，提交成功就绝不丢数据；性能最差 |
| `2` | buffer → page cache，再由后台线程每秒 fsync | MySQL 挂了不丢，操作系统宕机可能丢 1 秒；性能最好 |
| `0` | 不主动刷，后台线程每秒把 buffer → page cache → fsync | 实例崩溃最多丢 1 秒事务；折中方案 |

![三种刷盘策略](/imgs/mysql/redo-log/image-20241203222119470.png)

后台线程除了每秒一次的轮询，当 buffer 占用接近 `innodb_log_buffer_size` 的一半时也会主动刷盘。这意味着**未提交事务的 redo 记录也可能被刷盘**——这不要紧，因为崩溃恢复时会根据事务状态决定回滚还是提交，不会把未提交的数据留下。

本机两版的默认值都是 `1`：

```sql
SHOW VARIABLES LIKE 'innodb_flush_log_at_trx_commit';
```

8.4.13 与 5.7.44 查到的值都是 `1`。

原稿用一个存储过程做了刷盘策略的性能对比：向表中插入 3 万行、每行显式 COMMIT，参数为 1 时耗时约 26 秒，改为 0 或 2 后耗时会大幅下降——原因是后两者大大减少了 fsync 次数。这个结论方向是对的，但**具体耗时会因机器、磁盘和版本差异极大**，不能照搬秒数。更值得记住的优化是：应该把 3 万行插入放进一个事务、最后提交一次，而不是每行提交一次。把参数设为 0 或 2 来换性能，代价是放弃 ACID 中的持久性，需要明确评估业务能否接受。

## 写入 redo log buffer 的细节

### Mini-Transaction

MySQL 把对底层页面的一次原子访问称为一个 **Mini-Transaction（mtr）**，例如向某个索引的 B+ 树插入一条记录。一个事务包含若干语句，每条语句由若干 mtr 组成，每个 mtr 又包含一组 redo 日志。**一组 mtr 日志是不可分割的整体**，崩溃恢复时要么全部重做、要么全部不做。

![事务、语句、mtr 与 redo 日志的层级](/imgs/mysql/redo-log/image-20220710220653131.png)

### 日志如何写进 buffer

写 buffer 是顺序的，用全局变量 `buf_free` 指明下一条日志该写到哪个 block 的哪个偏移量。一个 mtr 产生的多条日志不是逐条写入，而是先在别处暂存，等 mtr 结束时整组一次性复制进 buffer。不同事务的 mtr 可能交替执行，因此 buffer 里不同事务的日志是交错存放的——这正是为什么恢复时要靠 mtr 边界和事务 ID 来区分归属。

![buf_free 与写入位置](/imgs/mysql/redo-log/image-20241203232744535.png)

![多个事务的 mtr 日志](/imgs/mysql/redo-log/image-20241203232902044.png)

![交替写入 buffer](/imgs/mysql/redo-log/image-20241203232920245.png)

### redo log block 结构

一个 redo log block 是 512 字节，由日志头（12 字节）、日志体（496 字节）和日志尾（4 字节）组成。头尾存管理信息，真正的数据在 body 里。

![block 结构](/imgs/mysql/redo-log/image-20241203232953485.png)

![block 头尾属性](/imgs/mysql/redo-log/image-20241203233010937.png)

为什么是 512 字节？因为机械磁盘的默认扇区就是 512 字节，每次只写一个扇区大小能保证写入的原子性——否则跨两个扇区写入时，一个成功一个失败就会出现半截日志。

## 本篇小结

![redo log 小结](/imgs/mysql/redo-log/redo-summary.webp)

- **作用**：采用 WAL，先写日志再写磁盘，已提交事务的修改即使宕机也能靠 redo log 恢复，保证持久性。
- **组成**：内存的 redo log buffer（block 为单位）+ 磁盘的 redo log file（8.0.30 起是 32 个文件，由 innodb_redo_log_capacity 统一控制总容量）。
- **写入**：顺序追加、循环覆盖；`write pos` 与 `checkpoint` 之间是可用空间，追上就必须推进 checkpoint。
- **刷盘**：`innodb_flush_log_at_trx_commit` 取 1 最安全（默认），取 2 或 0 用持久性换性能。
- **单位**：mtr 是 InnoDB 页面操作的原子单位，恢复时以 mtr 日志组为不可分割的整体。

redo log 解决的是"已提交的修改不能丢"，但事务回滚和多版本读靠的是另一套日志。下一篇讲 undo log 及 purge 如何承担这部分职责。
