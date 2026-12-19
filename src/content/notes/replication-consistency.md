---
title: 复制延迟与一致性：半同步、并行复制与无损复制
section: 复制与高可用
order: 43
description: 定位复制延迟，比较半同步与并行回放的一致性边界。
published: false
---

本文基于 **MySQL 8.4 LTS**，与 5.7 的差异单独标注；文中实测输出来自本机 8.4.13（端口 3307）与 5.7.44（端口 3308）。

上一篇搭好了一主一从，两个 `Yes` 都亮了。但"通道通了"不等于"数据一致"：主库提交成功，从库可能还没收到，或者收到了还没执行完。这一篇就拆这两个问题——延迟从哪里来，以及有哪些手段能把一致性往前推。

## 延迟从哪里来：T1、T2、T3

衡量延迟要先定义时间点。同一个事务在主从之间经过三个阶段：

1. **T1**：主库执行完事务，写入 binlog；
2. **T2**：从库接收完这个事务的 binlog；
3. **T3**：从库执行完这个事务。

那么：

- `T2 − T1` 是网络传输耗时；
- `T3 − T2` 是从库回放耗时；
- 业务感知的延迟是 `T3 − T1`。

网络正常时，`T2 − T1` 非常小，延迟主要来自 `T3 − T2`。换句话说，**从库消费 relay log 的速度赶不上主库生产 binlog 的速度**，才是主备延迟的主因。

![异步复制中事务的三个时间点](/imgs/mysql/replication-consistency/image-20220329233747296.png)

## 怎么度量延迟

最直接的是复制状态里的 `Seconds_Behind_Source`（5.7 叫 `Seconds_Behind_Master`）：

```sql
SHOW REPLICA STATUS\G
```

它表示从库当前落后主库多少秒。但这个数字有几个坑：

- 它根据事件里记录的主库执行时间推算，不是精确的真实时间差；
- 从库没有事件可回放时可能显示 0，即使这时候还有网络上的事件在途；
- 大事务回放期间值的跳变会很明显。

更可靠的判断方式是拿一个已知的事务 GTID 去比对：主库执行 `SHOW BINARY LOG STATUS` 看 `Executed_Gtid_Set`，从库看 `Executed_Gtid_Set`，集合一致才算真正追平。或者用心跳表定期写入时间戳，在从库读这个时间戳算差值。

## 延迟的常见原因

从库的回放能力跟不上，通常是下面几类原因：

- **机器性能差**：从库配置低于主库，或者一台机器跑了多个实例；
- **从库压力过大**：从库同时承担大量读请求，甚至跑分析任务，CPU 被占满；
- **大事务**：一次性 `DELETE` 几百万行、`INSERT ... SELECT` 大批数据，主库可以并行写，从库回放时却是一个大事务顺序执行；
- **大表 DDL**：主库加字段花了 10 分钟，从库回放同一个 DDL 也要 10 分钟，这期间复制基本停滞；
- **单线程回放**：默认只有一个 applier 线程，这正是并行复制要解决的问题。

对应的缓解手段也很直接：

1. 拆分大事务，比如把一次大 `DELETE` 改成每批几千行的循环，中间加短暂 sleep；
2. 避免慢 SQL 和全表扫描，减少从库额外负担；
3. 提高从库配置，缩短主从处理能力差；
4. 缩短链路，同机房或专线，减少网络往返；
5. 实时性要求高的读直接走主库，从库只做灾备和备份。

最后一条是最实用的兜底：不要指望把所有延迟都消除，而是在业务侧标记哪些读必须走主库。

## 异步复制为什么会丢数据

默认的异步复制里，主库写完 binlog 就返回客户端，不等从库确认。如果主库在"提交完成、日志尚未传出"这个窗口宕机，这部分已提交事务在从库上就不存在。此时把从库提升为新主，客户端看到的数据就"倒退"了。

解决方向是让主库提交前等一下从库的确认。但"等多久、等几个、等到哪一步"有不同的答案，于是有了三种复制模式。

## 半同步：等到从库确认

MySQL 5.5 引入半同步复制。主库提交事务时，至少等一个从库确认"收到事件并写入 relay log"才返回。相比异步，它把"主库有、从库没有"的窗口压缩到了极小。

先看主库一次事务写入与复制相关的四步：

1. InnoDB redo log 写入（prepare）；
2. binlog 写入并刷盘；
3. InnoDB redo log 提交（commit）；
4. 把 binlog 事件发给从库。

按照等待时机的不同，有两种半同步：

- **AFTER_COMMIT**（5.5 的 after-commit）：主库先完成第 3 步提交，再在第 4 步等从库 ACK。问题是提交已经发生，其他会话能看到这个事务，主库此时宕机就会出现"别人看见了、从库却没有"的情况；
- **AFTER_SYNC**（5.7 引入的增强半同步，也叫无损复制）：主库在第 2 步刷完 binlog 后先等 ACK，收到后才做第 3 步提交。所有会话同时在提交后看到事务，主库宕机时所有已确认事务都在从库的 relay log 里。

![半同步复制的时序](/imgs/mysql/replication-consistency/image-20230304142800196.png)

![半同步中主库等待 ACK 的位置](/imgs/mysql/replication-consistency/image-20220329233800680.png)

**8.4 默认使用 AFTER_SYNC**，这是官方推荐配置。相关参数也随术语改了名：

| 5.7 参数 | 8.4 参数 | 说明 |
|---|---|---|
| `rpl_semi_sync_master_enabled` | `rpl_semi_sync_source_enabled` | 主库是否启用半同步 |
| `rpl_semi_sync_slave_enabled` | `rpl_semi_sync_replica_enabled` | 从库是否启用半同步 |
| `rpl_semi_sync_master_timeout` | `rpl_semi_sync_source_timeout` | 等待 ACK 超时（毫秒），默认 10000 |
| `rpl_semi_sync_master_wait_for_slave_count` | `rpl_semi_sync_source_wait_for_replica_count` | 需要几个从库确认，默认 1 |
| `rpl_semi_sync_master_wait_point` | `rpl_semi_sync_source_wait_point` | `AFTER_SYNC` 或 `AFTER_COMMIT` |

半同步插件需要显式安装（`semisync_source.so` 和 `semisync_replica.so`），本机两个实验实例都没有加载，所以 `SHOW VARIABLES LIKE 'rpl_semi_sync%'` 返回空。

### 半同步不是强一致

两点必须说清楚：

- **超时会降级**。`rpl_semi_sync_source_timeout` 默认 10000 毫秒，从库超过这个时间没 ACK，主库就退回异步继续提交。业务上那种"每几十分钟出现一次 10 秒整的慢请求"，很可能就是半同步在等 ACK。
- **ACK 只代表收到，不代表执行完**。从库把事件写进 relay log 就返回确认，从库的数据仍然可能落后。

所以半同步提高的是"主库宕机时不丢已返回成功的事务"这个保证，不是"随时读到最新数据"。后者要靠读主库或者等待 GTID。

## 一致性读的几种做法

读写分离架构下，用户写完立刻读，却从从库读到旧值——这是最常见的"数据不一致"投诉。既然延迟不能消除，就在读的路由上想办法：

![读写分离下的一致性处理](/imgs/mysql/replication-consistency/image-20220329233714671.png)

- **写后读主**：写操作之后的短时间内（比如几秒）强制读主库，之后回到从库。实现简单，是主流做法；
- **二次查询**：先读从库，读不到再去主库。要注意限流，避免恶意请求把压力全部打回主库；
- **按业务分级**：交易、订单这类实时性要求高的读写都走主库，报表、历史查询走从库；
- **等待 GTID 追平**：会话记下自己写事务的 GTID，读之前用 `WAIT_FOR_EXECUTED_GTID_SET()` 等待从库执行到这个编号。精确，但会引入等待时间，需要配合超时。

还有一种"给记录加写锁再读"的做法，能让同一份数据读出一致结果，但这样从库就退化成纯备份，失去了分担读压力的意义。

## 并行复制：让回放追上生产

默认单线程回放是延迟的结构性原因。从 5.6 起，MySQL 逐步引入多线程回放（MTS，multi-threaded slave），核心思路是：**主库上能并行提交的事务，从库上也可以并行回放**。

### 5.6：按库并行

![5.6 按库并行回放](/imgs/mysql/replication-consistency/image-20230304142846396.png)

5.6 的并行粒度是"库"：不同库的事务分给不同 worker，同一库内仍然串行。实现简单，但单库多表的业务场景完全享受不到并行。

### 5.7：基于组提交

5.7 用组提交信息判断事务能否并行。同一个组里提交的事务意味着它们互不冲突（没改同一行），从库可以安全地并行回放。

组提交信息写进 binlog，表现为两个字段：

- `last_committed`：事务提交时上一组的编号；
- `sequence_number`：事务自己的序号。

`last_committed` 相同的事务属于同一组，可以并行。即使没开 GTID，5.7 也会写一种 `ANONYMOUS_GTID_LOG_EVENT` 来携带这些信息。用 `mysqlbinlog` 能看到：

![mysqlbinlog 中的组提交信息](/imgs/mysql/replication-consistency/image-20230304143034267.png)

同时 5.7 引入 `slave_parallel_type=LOGICAL_CLOCK` 选择组提交模式，并用 `slave_preserve_commit_order=1` 保证从库提交顺序与主库一致——否则并行回放后顺序乱了，读出的数据可能和主库不同。

### 8.0：基于写集合

5.7 的组提交有个前提：在同一组提交的事务互不冲突。但并发事务如果提交时间错开，即使改的是不同行，也会被判定为有依赖。8.0 改为跟踪事务的**写集合**（write set）：把每个事务修改行的主键做哈希，比较不同事务的哈希集合是否重叠，不重叠就能并行。粒度细到行级。

### 8.4：WRITESET 成为唯一模式

这里又有一处原稿与新版的关键差异。原稿列了一串 5.7 的并行复制参数，其中 `binlog_transaction_dependency_tracking` 用来在 `COMMIT_ORDER` 与 `WRITESET` 之间切换。这个参数在 8.4 中**已经移除**，服务器固定使用 WRITESET 行为，不再提供选项。

本机实测对照：

| 参数 | 8.4.13 | 5.7.44 |
|---|---|---|
| 并行线程数 | `replica_parallel_workers = 4` | `slave_parallel_workers = 0`（单线程） |
| 并行类型 | `replica_parallel_type = LOGICAL_CLOCK` | `slave_parallel_type = DATABASE` |
| 保序提交 | `replica_preserve_commit_order = ON` | `slave_preserve_commit_order = OFF` |
| 依赖跟踪模式 | 已移除，固定 WRITESET | `binlog_transaction_dependency_tracking = COMMIT_ORDER` |
| 写集合哈希算法 | 已移除，内置 | `transaction_write_set_extraction = OFF` |
| 依赖历史大小 | `binlog_transaction_dependency_history_size = 25000` | 无 |
| 元数据仓库 | 固定为 TABLE | `master_info_repository` / `relay_log_info_repository` 可配 |

`master_info_repository`、`relay_log_info_repository`、`transaction_write_set_extraction` 在 8.4 中也已移除，写进配置会导致启动失败。旧教程里的那套 `slave-parallel-type=LOGICAL_CLOCK` 配置需要整体改写。

在 8.4 上开启并行回放，只需要：

```ini
[mysqld]
replica_parallel_type=LOGICAL_CLOCK
replica_parallel_workers=4
replica_preserve_commit_order=ON
```

线程数不是越大越好：超过主库实际并发度之后只会增加协调开销。从 4 或 8 开始，用状态表观察 worker 的负载再调。

### 监控并行回放

5.7 起 `performance_schema` 提供了比 `SHOW REPLICA STATUS` 更细的复制观测：

```sql
SELECT * FROM performance_schema.replication_applier_status_by_worker;
```

![performance_schema 中与复制相关的表](/imgs/mysql/replication-consistency/image-20230313214714396.png)

这张表能看到每个 worker 的状态、最后应用的事务、重试次数。如果某个 worker 长期空闲而另一个堆积，说明并行度 or 依赖判断没有生效，需要回头检查分片键和事务模型。

## 组复制：把一致性交给协议

半同步与并行复制都是在异步复制框架上做修补。要真正保证"提交的事务在多数节点上都存在"，需要换模型：组复制（MGR）。

MGR 把多个节点组成复制组，读写事务提交前要通过一致性层获得多数派（大于 N/2）同意，只读事务可以直接提交。节点之间用原子消息和全局有序消息保证数据一致。三个节点中挂掉一个，剩两个仍构成多数派，服务继续；挂掉两个就不可写。

MGR 的具体架构、单主与多主模式、以及与 InnoDB Cluster 的关系，放到下一篇"高可用架构"里展开。

## 小结

- 延迟主要是 `T3 − T1`，其中 `T3 − T2`（从库回放）占大头；`Seconds_Behind_Source` 只能作为粗略指标。
- 半同步让主库提交前等从库 ACK；8.4 默认 `AFTER_SYNC`（无损复制），参数名从 `master/slave` 换成 `source/replica`。超时会降级为异步，所以半同步不等于强一致。
- 并行回放从 5.6 的按库、5.7 的组提交，演进到 8.0 的写集合；8.4 固定 WRITESET，`binlog_transaction_dependency_tracking` 等参数已移除。
- 业务侧的读路由策略（写后读主、二次查询、按业务分级、等待 GTID）仍是解决"读写分离读到旧值"的直接手段。

下一篇从复制机制跳到架构层：主从、双主、MHA、MGR 这些拓扑各自解决什么问题，以及今天该怎么选。
