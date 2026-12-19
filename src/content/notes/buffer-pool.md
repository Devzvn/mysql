---
title: Buffer Pool：页缓存、LRU 与刷脏
section: 存储引擎
order: 21
description: 理解缓冲池的分链表 LRU、脏页刷新与命中率诊断。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。

InnoDB 是以页为单位管理存储的，增删改查本质上都是在访问页。磁盘 IO 很慢，内存很快，所以 InnoDB 向操作系统申请一大块内存作为**缓冲池（Buffer Pool）**，把磁盘上的页缓存进来，访问前先看内存里有没有。这是 InnoDB 性能的核心，值得单独一篇讲透。

## 缓冲池不是查询缓存

先纠正一个常见混淆：缓冲池（Buffer Pool）和查询缓存（Query Cache）不是一回事。

- **缓冲池**：InnoDB 引擎层的页缓存，缓存的是数据页、索引页、Change Buffer、锁信息、自适应哈希、数据字典等真实数据。它缓存的是"页"，是物理层面的加速。
- **查询缓存**：Server 层缓存"查询结果"，同样的 SQL 直接返回结果。命中条件苛刻（SQL 必须完全一致），且表一变就失效，命中率低。

![InnoDB 缓冲池包含的内容](/imgs/mysql/buffer-pool/image-20241130155619092-1732957029174-20.png)

**关键版本事实**：查询缓存从 5.7.20 起被弃用，**8.0 中被彻底删除**。本机 8.4.13 查 `query_cache%` 无任何输出（前面 5.7.44 还有 `query_cache_type=OFF`）。所以 8.x 里只需要关心缓冲池，不要再讨论查询缓存。

缓冲池的缓存策略遵循"位置 + 频次"：位置决定效率——数据放内存就能直接访问；频次决定优先级——缓冲池有限（比如磁盘 200G、内存 16G、缓冲池 1G），只能优先缓存高频热数据。此外还有**预读**机制，利用局部性原理，访问某些数据时提前把它周围的页加载进来。

## 缓冲池如何读写数据

读操作：页面读请求到来时，先判断页是否在缓冲池。命中就直接读；未命中则从磁盘加载到缓冲池再读。

![缓冲池的读流程](/imgs/mysql/buffer-pool/image-20241130155925699-1732957029174-21.png)

写操作：先修改缓冲池里的页，页变成脏页，之后以一定频率刷回磁盘，而不是每次更新都立即回写。这个回写由 checkpoint 机制驱动。

![脏页刷盘的 checkpoint 机制](/imgs/mysql/buffer-pool/image-20241130160203676-1732957029174-22.png)

这里有个必须回答的问题：改了缓冲池还没刷盘就宕机怎么办？这正是 Redo Log 与 Undo Log 存在的意义——Redo 保证已提交事务的持久性（崩溃后重做），Undo 保证事务回滚与 MVCC。缓冲池负责性能，日志负责可靠性，两者配合才完整。

## 三种页与三条链表

缓冲池用链表管理页。页按状态分三种：

- **free page**：空闲页，未被使用。
- **clean page**：已使用，数据未修改，与磁盘一致。
- **dirty page**：脏页，数据被修改过，与磁盘不一致。

对应三条链表：

- **free list**：管理空闲页。
- **flush list**：管理脏页，按修改时间排序，负责刷盘。注意脏页同时也在 LRU 链表里，两条链表职责不同：LRU 管页的可用性与淘汰，flush 管脏页刷盘。
- **lru list**：管理正在使用的 clean/dirty 页。

有新的页要读入时：先看 free list 有没有空闲页，有就取一个放进 LRU；没有就按 LRU 淘汰尾部的页，腾出空间。

## 改进型 LRU：为什么不直接淘汰队尾

普通 LRU 是"末尾淘汰法"，新数据插到链表头，空间不够时淘汰尾部。但数据库场景有两个问题：

1. **预读污染**：预读加载进来的页可能根本不会被访问，却占了热数据的位置。
2. **全表扫描污染**：一次大表的全表扫描会把大量冷页灌进缓冲池，把真正的热点全挤出去。

InnoDB 的改进型 LRU 把链表分成两段：以 midpoint 为界，前面是 **new 区（热数据，占 63%）**，后面是 **old 区（冷数据，占 37%）**。

- 新读入的页从 **midpoint（new/old 交界）** 插入，而不是直接从头部插入。
- 如果页很快被再次访问，就向 new 头部移动；如果一直没被访问，就逐步向 old 尾部移动，等待淘汰。

这样，预读和全表扫描进来的页待在 old 区，很快被淘汰，不会冲击 new 区的热点数据。控制参数：

- `innodb_old_blocks_pct`：old 区占比，默认 37。
- `innodb_old_blocks_time`：页进入 old 区后，多久内被访问不移动到 new 区，默认 1000ms——这挡住了"扫完一遍马上又访问一次"这种伪热点。

本机 8.4.13 实测：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>Variable_name	Value
innodb_old_blocks_pct	37
innodb_old_blocks_time	1000</code></pre>
</div>

## 配置缓冲池大小与实例

### 大小

用 `innodb_buffer_pool_size` 查看和设置。本机 8.4.13 默认 256MB（268435456 字节）：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
Variable_name	Value
innodb_buffer_pool_size	268435456   -- 256MB</code></pre>
</div>

可以动态调大（5.7 起支持在线调整，无需重启）：

```sql
SET GLOBAL innodb_buffer_pool_size = 536870912;  -- 512MB
```

或写进配置文件永久生效：

```ini
[mysqld]
innodb_buffer_pool_size = 536870912
```

经验值：专用数据库服务器上，设置为物理内存的 60%~80%，给操作系统和其他进程留足余量。太小会导致频繁磁盘 IO，太大可能引发交换（swap），反而更慢。

![查看缓冲池大小](/imgs/mysql/buffer-pool/image-20241207191507632.png)

![修改缓冲池大小](/imgs/mysql/buffer-pool/image-20241207191528811.png)

### 多实例

缓冲池本质是 InnoDB 申请的一块连续内存，多线程访问时要加锁。缓冲池很大且并发很高时，单一实例可能成为争用点。可以把它拆成多个独立实例，各自申请内存、各自管理链表，互不干扰，提升并发。

由 `innodb_buffer_pool_instances` 控制，需启动时设置：

```ini
[mysqld]
innodb_buffer_pool_instances = 2
```

本机实测该值为 1。经验规则：缓冲池小于 1GB 时多实例意义不大，较大时可设为 8 或 16。此外还有 `innodb_buffer_pool_chunk_size`（本机 128MB），缓冲池大小会按 chunk 对齐。

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>Variable_name	Value
innodb_buffer_pool_instances	1
innodb_buffer_pool_chunk_size	134217728</code></pre>
</div>

![缓冲池多实例配置](/imgs/mysql/buffer-pool/image-20241207191550097.png)

## 命中率诊断

缓冲池效果好不好，看命中率。核心状态变量：

- `Innodb_buffer_pool_read_requests`：逻辑读次数（从缓冲池读）。
- `Innodb_buffer_pool_reads`：物理读次数（缓冲池没有，从磁盘读）。

命中率 = (read_requests − reads) / read_requests。本机实测：

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>Variable_name	Value
Innodb_buffer_pool_read_requests	22051
Innodb_buffer_pool_reads	989
-- 命中率 ≈ (22051-989)/22051 ≈ 95.5%</code></pre>
</div>

命中率应保持在 99% 以上为佳。若明显偏低，先检查缓冲池是否太小、是否有全表扫描、热点数据是否远超内存容量。结合 `SHOW ENGINE INNODB STATUS` 和前面监控篇的 sys schema 视图，能进一步定位。

## 相关内存组件（辨析）

缓冲池是最大的一块，但 InnoDB 内存结构里还有几个容易混淆的组件，顺带辨析：

- **Change Buffer**：缓存对非唯一二级索引的修改。为什么非唯一？唯一索引修改时必须做唯一性校验，得读磁盘，无法用写缓冲。占缓冲池的比例由 `innodb_change_buffer_max_size` 控制，本机默认 25（%）。
- **Adaptive Hash Index**：自动为热点页建哈希索引加速查找。**注意**：8.4 里它**默认是 OFF**（本机实测），和原稿"自动开启"的印象不同；可用 `SET GLOBAL innodb_adaptive_hash_index=ON` 动态打开，是否值得开要看具体负载。
- **Log Buffer**：暂存 redo 数据，本机默认 64MB（`innodb_log_buffer_size=67108864`），由 `innodb_flush_log_at_trx_commit` 控制刷盘策略（默认 1，最安全）。

<div class="run-result">
<p>运行结果 · MySQL 8.4.13</p>
<pre><code>Variable_name	Value
innodb_change_buffer_max_size	25
innodb_adaptive_hash_index	OFF
innodb_log_buffer_size	67108864
innodb_flush_log_at_trx_commit	1</code></pre>
</div>

## 小结

- 缓冲池是 InnoDB 的页缓存，不是查询缓存；查询缓存在 8.0 已被删除。
- 读写都先走缓冲池：读命中直接返回，写先改内存再由 checkpoint 刷脏；Redo/Undo 兜底宕机安全。
- 页分 free/clean/dirty 三种，由 free/flush/lru 三条链表管理；改进型 LRU 分 new/old 两段，新页从 midpoint 插入，避免预读和全表扫描污染热点。
- 大小设为物理内存 60%~80%，大缓冲池可拆多实例；命中率 = (逻辑读 − 物理读) / 逻辑读，应 >99%。
- 8.4 自适应哈希索引默认 OFF，Log Buffer 默认 64MB——两处与原稿/旧版本的差异要注意。

下一篇讲分区表：把一张大表按规则拆到多个物理位置，以及分区裁剪如何加速查询。
