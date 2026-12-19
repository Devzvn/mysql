---
title: 监控与调优：状态变量、Performance Schema 与参数配置
section: 运维与调优
order: 48
description: 把状态变量、Performance Schema 和参数调整连成诊断链路。
published: false
---

本文基于 **MySQL 8.4 LTS**，与 5.7 的差异单独标注；文中实测输出来自本机 8.4.13（端口 3307）。

调优不是凭感觉改参数，而是一条闭环：**先观测，再定位，最后调整并验证**。这一篇把前面散落的诊断工具串成链路——从最快的状态变量，到细粒度的 Performance Schema，再到参数调整的原则。慢查询、索引、锁、复制的具体诊断已在对应篇章展开，这里聚焦"怎么建立全局视角、怎么避免常见的调参误区"。

## 调优的正确顺序

遇到"数据库慢"，很多人第一反应是改 `my.cnf` 加缓冲池。这是错的顺序。正确的优先级是：

1. **先改 SQL 和索引**：一条缺索引的 SQL 能拖垮整个实例，加再多内存也救不了；
2. **再看数据结构与访问模式**：数据量、冷热分布、连接数是否合理；
3. **最后才调参数**：参数调整解决的是资源分配问题，前提是前两步已经做好。

监控贯穿全程：没有数据支撑的调优等于瞎猜。先看全局，再逐层下钻。

## 第一层：状态变量

状态变量是成本最低的观测入口，用 `SHOW GLOBAL STATUS` 查看。它们大多是**累计值**，要看趋势得间隔采样做差，而不是只看某一时刻的绝对值。本机实测的几个常用项：

<div class="run-result">
<p>运行结果（MySQL 8.4.13，端口 3307，实例启动 63 秒时的快照）</p>
<pre><code>Variable_name                       Value
Com_insert                          8
Com_select                          57
Connections                         30
Innodb_buffer_pool_read_requests    20871
Innodb_buffer_pool_reads            969
Questions                           412
Slow_queries                        0
Threads_connected                   1
Uptime                              63</code></pre>
</div>

几个关键比值比绝对值更有意义：

- **缓冲池命中率** = `1 − Innodb_buffer_pool_reads / Innodb_buffer_pool_read_requests`。本机约 `1 − 969/20871 ≈ 95.4%`。读请求没命中缓冲池才去磁盘，这个比例越低说明磁盘 I/O 压力越大；
- **慢查询数** `Slow_queries`：持续增长说明有 SQL 需要优化，配合慢查询日志定位（见第 29 篇）；
- **连接数** `Threads_connected` 与 `max_connections` 的比值：接近上限要警惕连接打满；
- **QPS** ≈ `Questions / Uptime`，是粗略的吞吐指标。

`Com_*` 系列是各类语句的执行次数，`Com_select`、`Com_insert`、`Com_update`、`Com_delete` 能看出读写比例。状态变量可以用 `SHOW GLOBAL STATUS LIKE 'xxx'` 过滤，也可以查 `performance_schema.global_status` 表——后者更方便做 SQL 聚合和留存。

## 第二层：Performance Schema

状态变量告诉你"发生了多少"，Performance Schema 告诉你"具体是谁、哪条 SQL、花了多久"。本机实测它默认开启：

<div class="run-result">
<p>运行结果（MySQL 8.4.13，端口 3307）</p>
<pre><code>Variable_name        Value
performance_schema  ON

consumers
7</code></pre>
</div>

`setup_consumers` 表控制采集哪些数据，`setup_instruments` 控制采集哪些事件。默认开启的是基础项，更细的采集（如语句摘要、阶段、锁）可以按需打开，但要注意性能开销。

### sys schema：把原始数据变成人能看的视图

Performance Schema 的原始表数据量巨大且难以直接读。8.0 起随服务器提供的 `sys` schema 是一层封装好的视图，把原始数据整理成可直接查询的诊断报表。本机实测有 100 个视图：

<div class="run-result">
<p>运行结果（MySQL 8.4.13，端口 3307）</p>
<pre><code>sys_views
100</code></pre>
</div>

几个最常用的：

- `sys.statement_analysis`：按执行次数、总耗时、平均延迟聚合的语句统计，直接告诉你哪些 SQL 最该优化；
- `sys.schema_table_statistics`：每张表的读写与 I/O 统计；
- `sys.innodb_buffer_stats_by_table`：各表占用缓冲池的情况；
- `sys.session`：当前会话及其正在执行的语句；
- `sys.statements_with_temp_tables`、`sys.statements_with_full_table_scans`：找出产生临时表和全表扫描的 SQL。

本机 `sys.statement_analysis` 的一条实测记录（前面演练备份时执行的 DROP 语句）：

<div class="run-result">
<p>运行结果（MySQL 8.4.13，端口 3307，节选）</p>
<pre><code>query: DROP SCHEMA `notes_bak`
exec_count: 2
total_latency: 34.66 ms
avg_latency: 17.33 ms
lock_latency: 19.00 us
rows_examined: 0
tmp_disk_tables: 0
digest: 5b5948c5f6b8ea08c234d32305ea8d5443e10ae85452c6cc7a9e1a8fa9c361ff
first_seen: 2026-12-18 22:08:46.008246
last_seen: 2026-12-18 22:08:52.949174</code></pre>
</div>

`digest` 是语句的归一化哈希——把字面值替换成占位符后生成的指纹，用于把同类 SQL 聚合在一起。5.7 里这些视图的名字带 `x$` 前缀表示原始单位版本，`sys` 在 8.x 中继续作为标准诊断工具提供。

## 第三层：EXPLAIN 与锁诊断

当 `sys.statement_analysis` 指出某条 SQL 有问题，就用 `EXPLAIN` 看执行计划（第 26 篇已详述）。当发现等待，就查锁：

- 8.4 用 `performance_schema.data_locks` 和 `data_lock_waits` 查看当前锁与等待关系；
- 5.7 用 `information_schema.INNODB_LOCKS` / `INNODB_LOCK_WAITS`，且只在发生等待时可见；
- `SHOW ENGINE INNODB STATUS\G` 的 `TRANSACTIONS` 段能看到最近一次死锁的完整信息（第 35 篇已详述）。

这条链路是：**全局状态发现异常 → sys 视图定位到具体语句或表 → EXPLAIN / 锁表下钻到根因**。

## 第四层：参数配置

定位到根因之后才考虑调参数。参数分两类：

- **静态参数**：必须重启才能生效，如 `innodb_buffer_pool_size` 在多数版本需要重启（8.0 起支持部分在线调整）；
- **动态参数**：可以用 `SET GLOBAL` 在线改，如 `slow_query_log`、`long_query_time`。

### 配置的作用域与持久化

```sql
SET GLOBAL max_connections = 500;          -- 全局，重启后失效
SET SESSION sql_mode = '';                 -- 仅当前会话
SET PERSIST max_connections = 500;         -- 8.0 起，持久化到 mysqld-auto.cnf，重启仍生效
SET PERSIST_ONLY innodb_buffer_pool_size = 8G;  -- 只写配置，当前实例不生效，下次启动生效
```

`SET PERSIST` 是 8.0 引入的重要能力，5.7 没有。它写入数据目录下的 `mysqld-auto.cnf`，重启后仍生效，配置变更还能通过 `performance_schema.persisted_variables` 查询。误改了持久化参数用 `RESET PERSIST` 撤销。

### 几个关键参数的调整原则

- **`innodb_buffer_pool_size`**： InnoDB 最重要的参数，通常设为物理内存的 60%–75%。不是越大越好，要给操作系统和其他进程留内存；
- **`max_connections`**：连接数上限。调大之前先想想为什么连接这么多，是不是连接池配置不当或应用没及时释放；
- **`innodb_flush_log_at_trx_commit`** 与 **`sync_binlog`**：控制持久性与性能的权衡。双 1 最安全，放宽能提升写入吞吐但崩溃时可能丢事务（见日志组）；
- **`tmp_table_size` / `max_heap_table_size`**：内存临时表上限，过小会落盘产生磁盘临时表，可用 `sys.statements_with_temp_tables` 观察；
- **`long_query_time`**：慢查询阈值，默认 10 秒，排查时可调到 1 秒甚至更低。

**调参的铁律：一次只改一个，改完观察。** 同时改一堆参数，出了问题无法归因。每次调整前记录基线，调整后用同样的负载对比状态变量，确认改善再保留。

## 建立日常监控

生产环境不应靠人工偶尔 `SHOW STATUS`，要持续采集：

- **指标采集**：用 Prometheus + mysqld_exporter 或 PMM 定期抓状态变量和 Performance Schema 数据；
- **告警**：连接数使用率、复制延迟、慢查询增速、磁盘空间、缓冲池命中率设阈值；
- **日志**：错误日志、慢查询日志集中收集（第 40 篇已述）；
- **基线**：记录业务高峰时段的正常指标范围，异常时才有对比依据。

## 5.7 与 8.4 对照

| 能力 | 5.7 | 8.4 |
|---|---|---|
| 诊断视图 | `sys` schema（带 `x$` 原始表） | `sys` schema，配合 Performance Schema |
| 锁信息 | `INNODB_LOCKS` / `INNODB_LOCK_WAITS` | `data_locks` / `data_lock_waits` |
| 参数持久化 | 无，只能写配置文件 | `SET PERSIST` / `RESET PERSIST` |
| 语句哈希 | `performance_schema` 摘要 | `statement_analysis` 的 `digest` |
| 密码组件 | `validate_password` 插件 | 组件化（需安装） |

## 小结

- 调优顺序是 SQL 与索引 → 数据结构 → 参数，监控贯穿全程；先观测再动手。
- 状态变量看累计值和比值，缓冲池命中率、慢查询增速、连接数使用率比绝对值有用。
- Performance Schema 定位细节，`sys` schema 把原始数据整理成可查的诊断视图，`statement_analysis` 直接指出最该优化的 SQL。
- 参数调整一次只改一个并观察；8.4 的 `SET PERSIST` 让配置变更可持久化、可追溯、可撤销。
- 生产环境要建立持续采集、告警和基线，不要靠临时手动排查。

下一篇是整套专栏的收尾：版本升级与兼容，讲清楚 8.0 → 8.4 → 9.7 与日历版本的关系，以及升级路上要避开的坑。
