---
title: MySQL 的整体架构：连接层、Server 层与存储引擎层
section: 导引
order: 2
description: 拆开连接管理、解析优化与可插拔存储引擎三层职责。
published: false
---

本文基于 **MySQL 8.4 LTS**，实测输出来自本机 8.4.13（端口 3307），与 5.7.44 的差异单独标注。上一篇给出了"一条 SQL 从客户端到磁盘"的地图，这一篇把地图上的分层结构放大：MySQL 自顶向下分成连接层、Server 层、存储引擎层和系统文件层，每层各管什么，为什么这么分。

## 四层结构总览

![MySQL 分层架构](/imgs/mysql/architecture-overview/image-20230226171112985-1732957029173-1.png)

换一张更细的视角看同一结构，能看到每层里的具体组件——连接层的各个客户端连接器、Server 层的连接池与解析器优化器、底下并列的多种存储引擎、最下层的文件系统：

![MySQL 分层架构组件细节](/imgs/mysql/architecture-overview/e06399565e1afb356be67a14ddbeaf27-1732957029174-14.png)

MySQL Server 自顶向下大致是四层：

- **网络连接层**：接 TCP 连接、认证、管线程；
- **服务层（Server 层）**：SQL 接口、解析、优化、执行，是 MySQL 的核心；
- **存储引擎层**：可插拔，负责数据的存储与提取；
- **系统文件层**：把数据和日志落到文件系统。

这个分层的最大价值是**隔离**：Server 层不关心底下是 InnoDB 还是 MyISAM，存储引擎也不关心 SQL 长什么样，两边靠一套接口通信。理解了这个，很多"为什么换个引擎 SQL 不用改""为什么优化器和引擎各有各的缓存"就都通了。

## 连接层：连接、认证与线程

应用访问 MySQL，第一件事是建立 TCP 连接。三次握手成功后，服务端对传来的账号密码做**身份认证**并从权限表取出权限；之后这个连接的权限判断都基于此刻读到的权限（所以改权限后已有连接不会立即生效，要重连）。

认证过后，服务端分配一个线程专门服务这个连接。线程从线程池里取，省去反复创建销毁的开销。通信方式是**半双工**——任一时刻要么客户端发、要么服务端收，不能同时双向。

本机 8.4.13 的连接层相关参数：

```sql
SHOW VARIABLES WHERE Variable_name IN ('max_connections','thread_cache_size','port','socket');
SHOW GLOBAL STATUS LIKE 'Threads_connected';
```

<div class="run-result">
<p>运行结果</p>
<pre><code>+-------------------+-------+
| Variable_name     | Value |
+-------------------+-------+
| max_connections   | 151   |
| port              | 3307  |
| socket            | MySQL |
| thread_cache_size | 9     |
+-------------------+-------+

+-------------------+-------+
| Variable_name     | Value |
+-------------------+-------+
| Threads_connected | 1     |
+-------------------+-------+</code></pre>
</div>

想知道每个连接此刻在干什么，用 `SHOW PROCESSLIST`：Id 是线程号（可以 `KILL`），User/Host 是发起者，Command 和 State 说明它正在做什么（Sleep 是空闲等待、Query 是执行语句、Locked 是被锁住），Info 是语句正文，`SHOW FULL PROCESSLIST` 才显示完整文本。

![SHOW PROCESSLIST 查看连接线程](/imgs/mysql/architecture-overview/image-20241207183009229.png)

一个常见现象：连接数打满报 `Too many connections`，先看 `max_connections` 和 `Threads_connected`，再查是不是有连接长期 Sleep 没释放——那是连接层的问题，跟 SQL 快慢无关。

## Server 层：SQL 接口到执行器

这是 MySQL 真正"思考"的地方，包含六块：连接池、系统管理与控制工具（备份恢复、安全、集群）、SQL 接口、解析器、查询优化器和缓存。核心链路是 **SQL 接口 → 解析器 → 优化器 → 执行器**。

![Server 层的查询处理流程](/imgs/mysql/architecture-overview/image-20230226180729374-1732957029173-9.png)

**SQL 接口**接收 DML、DDL、存储过程、视图、触发器等各种语句，返回结果。**解析器**先做词法分析（把字符串识别成关键字、表名、列名），再做语法分析生成解析树，预处理器检查表和列是否存在、别名有没有歧义。

**优化器**基于解析树和统计信息选执行路径：用不用索引、表之间怎么连接、条件怎么改写。它是决定 SQL 快慢的关键，等价变换（`5=5 and a>5` 化简成 `a>5`）、`min/max` 走索引端点、`LIMIT` 提前终止、`IN` 排序后二分都是它的活。优化器开关存在 `optimizer_switch` 里。

理解优化器能重写什么，得先看 SQL 的逻辑执行顺序——它和书写顺序并不一致：`FROM` → `ON` → `WHERE` → `GROUP BY` → `HAVING` → `SELECT` → `ORDER BY` → `LIMIT`。比如 `WHERE` 在 `SELECT` 之前执行，所以别名不能在 `WHERE` 里用；`LIMIT` 最后执行，优化器才敢提前终止扫描。

![SQL 的书写顺序与逻辑执行顺序](/imgs/mysql/architecture-overview/image-20241130155207929-1732957029174-15.png)

**执行器**执行前先检查权限，通过后按执行计划调用存储引擎接口取数，结果增量返回客户端。

### 用 OPTIMIZER_TRACE 看到三阶段

原稿把这三步讲成概念，其实 MySQL 会把过程记录下来。本机 8.4.13 对一条 `SELECT` 打开 `optimizer_trace` 后，输出的主干是：

```sql
SET optimizer_trace='enabled=on';
SELECT id, amount FROM notes_bak.t_order WHERE user_id=1;
SELECT JSON_PRETTY(TRACE) FROM information_schema.OPTIMIZER_TRACE LIMIT 1\G
```

<div class="run-result">
<p>运行结果</p>
<pre><code>+----+--------+
| id | amount |
+----+--------+
|  1 |  10.50 |
|  3 |  99.90 |
+----+--------+

{
  "steps": [
    { "join_preparation":  { ... "expanded_query": "select ... where user_id = 1" ... } },
    { "join_optimization": {
        "condition_processing": [ equality_propagation, constant_propagation, ... ],
        "rows_estimation":      [ { "table_scan": { "cost": 0.25, "rows": 5 } } ],
        "considered_execution_plans": [ { "access_type": "scan", "chosen": true } ]
      } },
    { "join_execution": { "steps": [] } }
  ]
}</code></pre>
</div>

三段正好对应概念：**join_preparation** 是解析与准备（把 `*` 展开成具体列），**join_optimization** 是优化（条件化简、估算扫描代价、挑访问路径），**join_execution** 是执行。同一条语句用 `EXPLAIN FORMAT=TREE` 看到的执行计划，正是优化阶段的产物：

```sql
EXPLAIN FORMAT=TREE SELECT id,amount FROM notes_bak.t_order WHERE user_id=1;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>EXPLAIN
-&gt; Filter: (notes_bak.t_order.user_id = 1)  (cost=0.75 rows=1)
    -&gt; Table scan on t_order  (cost=0.75 rows=5)</code></pre>
</div>

这张表只有 5 行，优化器算下来全表扫描（cost 0.75）比走索引还便宜，于是选了 scan——优化器选"错"索引的很多疑问，用 trace 一看代价估算就明白了。

### 查询缓存：5.7 有，8.4 没了

原稿花大量篇幅讲 `query_cache_type`、`Qcache_hits` 这些，那是 5.7 及更早的事。查询缓存缓存的是**查询结果本身**，要求 SQL 逐字符相同（空格、大小写、注释不同都不命中），任何表改动就让相关缓存全部失效，命中率极低、还拖慢写入。8.0 起整体移除。本机实测：

```sql
SHOW VARIABLES WHERE Variable_name IN ('have_query_cache','query_cache_type');
```

MySQL 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>+------------------+-------+
| Variable_name    | Value |
+------------------+-------+
| have_query_cache | NO    |   ← 查询缓存已移除
+------------------+-------+</code></pre>
</div>

```sql
SHOW VARIABLES WHERE Variable_name IN ('have_query_cache','query_cache_type','query_cache_size');
```

MySQL 5.7.44：

<div class="run-result">
<p>运行结果</p>
<pre><code>+------------------+---------+
| Variable_name    | Value   |
+------------------+---------+
| have_query_cache | YES     |
| query_cache_size | 1048576 |
| query_cache_type | OFF     |
+------------------+---------+</code></pre>
</div>

在 8.4 上执行 `SHOW VARIABLES LIKE 'query_cache%'` 没有任何输出。看到老资料让你调查询缓存，直接跳过——8.4 里承担缓存职责的是 InnoDB 的**缓冲池**（Buffer Pool），那是引擎层的东西，和查询缓存不是一回事。

## 存储引擎层：可插拔的取数层

存储引擎负责数据的存储与提取，和底层文件交互。Server 层的执行器通过统一接口调用它，接口屏蔽了不同引擎的差异。所以同一条 `SELECT` 底下换成 MyISAM 或 InnoDB，SQL 不用改，只是取数机制不同。

8.4 里 `SHOW ENGINES` 能看到所有引擎，只有 InnoDB 是默认且支持事务的；MEMORY、CSV、ARCHIVE 各有用途，第 17 篇逐个对比。插件式的意义在于：MySQL 把"怎么解析和优化 SQL"与"怎么把行写到磁盘"解耦了，这也是它能同时服务 OLTP 和分析场景的原因之一。

## 系统文件层：数据最终落在哪

最底层把数据和日志写到文件系统。日志文件包括：

- **错误日志**：默认开启，记录启停和异常，`SHOW VARIABLES LIKE '%log_error%'`；
- **通用查询日志**：记录所有查询，`%general%`；
- **二进制日志（binlog）**：记录所有更改操作，用于恢复和主从复制，`SHOW BINARY LOGS`；
- **慢查询日志**：记录超时的 SQL，默认阈值 10 秒，`%slow_query%` 与 `long_query_time`。

![错误日志参数](/imgs/mysql/architecture-overview/image-20241207182744888.png)

![二进制日志参数](/imgs/mysql/architecture-overview/image-20241207182813323.png)

![慢查询日志参数](/imgs/mysql/architecture-overview/image-20241207182924322.png)

这一层的文件构成在 8.x 变化很大——`.frm` 取消、表结构进 `.sdi`、redo 改成 `#innodb_redo` 目录，第 20 篇用本机数据目录逐个对照。这里先记住职责：**文件层是持久化的终点，前面所有层的努力最后都要落到这些文件上**。

## 一条写语句的完整链路

把四层串起来看一条 `UPDATE`：

1. 连接层收到语句，认证与线程就绪；
2. Server 层解析、优化、执行器检查权限，生成执行计划；
3. 执行器调 InnoDB 接口，InnoDB 先看缓冲池有没有这页，没有就从磁盘读入；
4. InnoDB 修改缓冲池中的页，写 redo log（保证持久），后台线程找时机把脏页刷回磁盘；
5. 如果开了 binlog，Server 层同时记一条 binlog 事件，供复制和恢复使用；
6. 文件层最终保存 `.ibd` 数据、redo、binlog 等文件。

注意 redo log 属于 InnoDB（引擎层），binlog 属于 Server 层——两者的协调靠两阶段提交，第 35 篇专门讲。这就是分层架构在一条写语句上的体现：每层各司其职，又通过明确的接口配合。

## 小结

| 层 | 管什么 | 关键对象 |
|---|---|---|
| 连接层 | TCP 连接、认证、线程 | `max_connections`、`SHOW PROCESSLIST` |
| Server 层 | SQL 接口、解析、优化、执行 | 解析器、优化器、`OPTIMIZER_TRACE`、binlog |
| 存储引擎层 | 存取数据、事务、锁 | InnoDB、缓冲池、redo |
| 系统文件层 | 数据落盘 | `.ibd`、`.sdi`、错误/慢查询日志 |

四层里，Server 层和引擎层的边界是理解 MySQL 的关键：优化器决定"怎么查"，存储引擎决定"怎么存"，两者通过接口协作。接下来 SQL 基础与数据库对象两组会填充 Server 层上半部分，存储引擎与索引两组深入下半部分，事务、日志、复制则沿着一条写语句往持久化和分布式延伸。

下一篇换一个视角：不拆结构，而是把 8.0 之后的版本脉络理清——为什么基线选 8.4 LTS，8.0 和 5.7 各是什么状态，26.x 的日历版本号又是什么意思。
