---
title: 慢查询日志与优化器诊断：slow log、TRACE 与 sys schema
section: 索引与查询优化
order: 29
description: 用慢日志定位 SQL，用 TRACE 和 sys schema 解释优化器行为。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）的日志与诊断工具；5.7.44 的差异单独标注。前面几篇回答“怎么读一条 SQL 的计划”，这一篇回答“先找到那条 SQL，再解释优化器为什么这么选”。

## 慢查询日志

慢查询日志记录执行时间超过阈值的 SQL。本机两个实例都在 `my.ini` 中启用了它：

```ini
slow_query_log=ON
long_query_time=2
```

查看配置：

```sql
SHOW VARIABLES WHERE Variable_name IN (
  'slow_query_log',
  'slow_query_log_file',
  'long_query_time',
  'log_queries_not_using_indexes',
  'min_examined_row_limit'
);
```

8.4.13 输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>Variable_name                  Value
log_queries_not_using_indexes  OFF
long_query_time                2.000000
min_examined_row_limit         0
slow_query_log                 ON
slow_query_log_file            D:\software\mysql-8.4.13\data\DESKTOP-3RM647L-slow.log</code></pre>
</div>

参数含义：

| 参数 | 作用 |
|---|---|
| slow_query_log | 是否开启慢日志 |
| slow_query_log_file | 日志路径 |
| long_query_time | 超过多少秒算慢，默认 2 秒 |
| log_queries_not_using_indexes | 是否记录未使用索引的查询 |
| min_examined_row_limit | 检查行数低于该值的不记录 |

生产环境通常开启慢日志；`log_queries_not_using_indexes` 要谨慎开启，因为它可能因大量“扫描 3 行小表”的 SQL 把日志写爆。

![慢查询定位](/imgs/mysql/slow-query-and-diagnostics/image-20241208153738647.png)

### 一次本地实测

为了快速产生日志，在会话里临时把阈值设为 0：

```sql
SET SESSION long_query_time = 0;
SELECT COUNT(*) FROM t_emp e1 JOIN t_emp e2 ON e1.age = e2.age;
```

日志文件片段：

<div class="run-result">
<p>运行结果</p>
<pre><code># Query_time: 0.000190  Lock_time: 0.000001 Rows_sent: 1  Rows_examined: 16
SET timestamp=1797516558;
SELECT COUNT(*) FROM t_emp e1 JOIN t_emp e2 ON e1.age=e2.age;</code></pre>
</div>

`Query_time` 是执行秒数，`Lock_time` 是等待锁的时间，`Rows_examined` 是检查行数，`Rows_sent` 是返回行数。检查很多、返回很少，通常意味着过滤发生在 Server 层，值得检查索引。

### 汇总慢日志

MySQL 工具包提供 `mysqldumpslow`：

```bash
mysqldumpslow -s t -t 10 /path/to/slow.log
```

它按总耗时排序并聚合相似 SQL。8.x 还支持把日志写入 `mysql.slow_log` 表，便于用 SQL 查询，但表形式有额外写入开销。

5.7 的慢日志字段与 8.4 大体相同；8.4 在 `log_slow_extra=ON` 时可记录更细的执行信息。

## 性能模式与 sys schema

Performance Schema 收集服务器内部事件，sys schema 是它上面的易读视图。本机 8.4.13 建立了 Performance Schema，因此可以直接查：

```sql
SELECT *
FROM sys.statements_with_full_table_scans
LIMIT 1\G
```

实测片段：

<div class="run-result">
<p>运行结果</p>
<pre><code>query: SELECT COLUMN_NAME , HISTOGRAM ... E_NAME = ? AND COLUMN_NAME = ?
db: mysql_notes
exec_count: 1
total_latency: 763.10 us
no_index_used_count: 1
rows_examined: 1
digest: 0c4df277581ad612a15f522d76629e40d6cc95213adf39475c1842c585f2bd50</code></pre>
</div>

摘要列把参数化后的 SQL 合并成同一个 digest，方便按模式统计，而不是被字面量拆散。

几个常用视图：

| 视图 | 用途 |
|---|---|
| statements_with_full_table_scans | 发生全表扫描的语句 |
| statements_with_temp_tables | 使用临时表的语句 |
| statements_with_sorting | 发生排序的语句 |
| schema_table_statistics | 表的读写与延迟概况 |
| innodb_buffer_pool_stats | 缓冲池状态 |
| schema_unused_indexes | 可能未被使用的索引 |

视图里的高延迟不一定来自 SQL 本身，也可能是锁等待、IO 抖动或并发排队。应结合 `latency`、`lock_latency`、`rows_examined` 一起看。

![sys schema 视图](/imgs/mysql/slow-query-and-diagnostics/image-20241208154228895.png)

## 优化器 TRACE

慢日志找到 SQL 后，TRACE 可以解释优化器为什么选择某个计划。

开启：

```sql
SET optimizer_trace='enabled=on';
SELECT * FROM t_emp WHERE age = 28;
SELECT QUERY, TRACE FROM information_schema.OPTIMIZER_TRACE\G
```

本机 8.4.13 输出包含 `QUERY` 与完整的 JSON `TRACE`，其中有 join 顺序、候选索引、成本估算等步骤。TRACE 只在当前会话记录刚执行过的语句，默认容量有限，不适合长期全局开启。

相关参数：

```sql
SHOW VARIABLES LIKE 'optimizer_trace%';
```

| 参数 | 作用 |
|---|---|
| optimizer_trace | 是否启用 |
| optimizer_trace_limit | 保留多少条语句 |
| optimizer_trace_offset | 从哪条开始显示 |
| optimizer_trace_max_mem_size | 单条 TRACE 的内存上限 |

TRACE 的主要内容是优化器内部步骤，日常诊断通常先看 `EXPLAIN ANALYZE`；只有需要解释“为什么这个索引没被选”时再读 TRACE。

5.7 也有 `information_schema.OPTIMIZER_TRACE`，但没有 TREE 与 ANALYZE 输出，排查时更依赖表格 EXPLAIN 与 TRACE 组合。

## 一条完整的诊断路径

假设线上反馈“某个列表页变慢”：

1. 从慢日志或 `sys.statements_with_runtimes_in_95th_percentile` 找到 SQL 指纹；
2. 用脱敏后的参数在开发库复现；
3. `EXPLAIN` 看估算计划；
4. `EXPLAIN ANALYZE` 看真实行数与耗时（8.x）；
5. 用 `sys.schema_table_statistics` 看表级读写压力；
6. 必要时用 TRACE 看候选路径与成本；
7. 验证索引、统计信息、直方图与参数；
8. 修改后重新压测，并保留前后计划。

不要把系统整体变慢直接归因于某一条 SQL。先确认它是高频、高延迟，还是只是日志里最显眼的一条。

## 小结

- 慢日志负责发现 SQL，关键字段是执行时间、检查行数与返回行数；
- sys schema 把 Performance Schema 汇总成可读视图；
- TRACE 用于解释优化器选择，不适合长期开启；
- 8.4 可用 EXPLAIN ANALYZE 与更丰富的 sys 视图，5.7 诊断链路更依赖表格计划与 TRACE；
- 诊断要先证明问题，再改索引或参数。
