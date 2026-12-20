---
title: Binlog：格式、写入与用途
section: 日志与恢复
order: 38
description: 比较 STATEMENT、ROW 与 MIXED 格式，并解释 binlog 的写入链路。
published: false
---

本文基于 **MySQL 8.4 LTS**，与 5.7 的差异单独标注；文中实测输出来自本机 8.4.13（端口 3307）与 5.7.44（端口 3308）。

前面两篇的 redo log、undo log 都属于 InnoDB 存储引擎层。Binlog（binary log，二进制日志）则是 **MySQL Server 层**的日志，记录所有表结构变更和表数据修改，不记录 SELECT、SHOW 这类只读操作。它以**事件（event）**为单位记录，还带有语句执行时间。Binlog 有两个核心用途——**主从复制**和**数据恢复**，备份、主备、主主、主从架构都离不开它。

## Binlog 相关参数

### 是否开启

```sql
SHOW VARIABLES LIKE '%log_bin%';
```

从 MySQL 8.0 起 binlog **默认开启**（8.0 之前默认关闭，需要显式配置 `log-bin`）。本机两版都在 my.ini 里显式开启了 binlog。MySQL 8.4.13 与 5.7.44 的实测形态相同，路径中的版本目录各自对应：

<div class="run-result">
<p>运行结果</p>
<pre><code>log_bin          = ON
log_bin_basename = D:\software\mysql-&lt;版本&gt;\data\mysql-bin
log_bin_index    = D:\software\mysql-&lt;版本&gt;\data\mysql-bin.index</code></pre>
</div>

几个关键变量：

- `log_bin_basename`：binlog 文件的基本名，后面追加序号表示每个文件；
- `log_bin_index`：索引文件，管理所有 binlog 文件；
- `log_bin_trust_function_creators`：开启 binlog 后对存储函数创建/调用的限制，默认 OFF。

### 过期与大小

```ini
[mysqld]
log-bin=mysql-bin
binlog_expire_logs_seconds=600
max_binlog_size=100M
```

- `binlog_expire_logs_seconds`：binlog 保留时长（秒），默认 2592000（30 天）。
- `max_binlog_size`：单个 binlog 文件大小上限，超过就切换新文件；但遇到一个大事务时会为保持事务完整而不切换，所以它不是硬限制。

这里有一个**两版关键差异**，写配置时别照抄旧资料：

| 用途 | 8.4 | 5.7 |
|---|---|---|
| 按秒过期 | `binlog_expire_logs_seconds`（本机 2592000） | 无此变量 |
| 按天过期 | 已移除 | `expire_logs_days`（本机 0，即不自动清理） |

`expire_logs_days` 从 8.0 起被 `binlog_expire_logs_seconds` 取代并在 8.4 中移除，用旧变量名启动 8.4 会报未知变量。原稿通篇用 `expire_logs_days`，在 8.4 上不适用，需按上表替换。

### 会话级关闭

```sql
-- session 级：当前会话的后续语句不写入 binlog
SET sql_log_bin=0;
```

恢复数据时常用它避免"恢复操作本身又产生 binlog"。

## 查看 Binlog

MySQL 每次启动会生成新的 binlog 文件，序号递增；文件大小超过 `max_binlog_size` 也会切换。查看当前文件列表：

```sql
SHOW BINARY LOGS;
```

本机 8.4.13 实测（每行还有 `Encrypted` 列，5.7 没有）：

<div class="run-result">
<p>运行结果</p>
<pre><code>Log_name          File_size  Encrypted
mysql-bin.000001  181        No
mysql-bin.000002  8048       No
mysql-bin.000003  8661       No</code></pre>
</div>

binlog 是二进制文件，要看内容得用 `mysqlbinlog` 工具，或者用 SQL 命令 `SHOW BINLOG EVENTS`：

```sql
SHOW BINLOG EVENTS IN 'mysql-bin.000003' LIMIT 30;
```

用 `mysqlbinlog` 解析时加 `-v` 可以把行事件显示成伪 SQL，加 `--base64-output=DECODE-ROWS` 可以少显示编码内容。常用形式：

```bash
mysqlbinlog --no-defaults -v mysql-bin.000003
mysqlbinlog --no-defaults -v --base64-output=DECODE-ROWS mysql-bin.000003 | tail -100
```

## Binlog 格式

`binlog_format` 有三种格式，8.4 与 5.7 默认都是 `ROW`。在 8.4 上它已是一个受限变量，运行时切换通常需要在会话或配置层面处理。

### Statement

记录每一条会修改数据的 SQL 语句。

- **优点**：不记录每行的变化，日志量小，减少磁盘 IO，存储和恢复更快。
- **缺点**：某些情况下会造成主从不一致，比如 `last_insert_id()`、`NOW()`、带 `LIMIT` 但没有 `ORDER BY` 的更新等依赖执行环境或不确定结果的语句。

### Row

不记录 SQL 语句上下文，只记录哪一行被改成了什么。从 MySQL 5.1.5 起支持。

- **优点**：清楚记录每行数据的修改细节；不会出现存储过程、函数、触发器在特定情况下无法正确复制的问题。
- **缺点**：批量操作会产生大量日志，`ALTER TABLE` 尤其明显。

### Mixed

从 5.1.8 起提供，是 Statement 与 Row 的结合：一般用 Statement 记录，遇到 Statement 无法正确复制的语句时自动改用 Row，由 MySQL 根据 SQL 选择。

### 实测：一条 UPDATE 在 Row 格式下的事件

本机在 8.4.13 上建库并做 INSERT/UPDATE/DELETE 后，用 `mysqlbinlog -v` 解析 mysql-bin.000003，能看到 Row 格式把每条数据变更拆成一组事件。以 UPDATE 为例：

<div class="run-result">
<p>运行结果</p>
<pre><code># at 8042
#261217 23:10:07 server id 84  end_log_pos 8121  Anonymous_GTID  last_committed=24
#261217 23:10:07 server id 84  end_log_pos 8198  Query  BEGIN
#261217 23:10:07 server id 84  end_log_pos 8274  Table_map: `binlog_demo`.`t` mapped to number 98
#261217 23:10:07 server id 84  end_log_pos 8332  Update_rows: table id 98 flags: STMT_END_F
### UPDATE `binlog_demo`.`t`
### WHERE
###   @1=1
###   @2='alice'
### SET
###   @1=1
###   @2='carol'
#261217 23:10:07 server id 84  end_log_pos 8363  Xid = 225
COMMIT</code></pre>
</div>

一个事务包含这些事件：

- `Query` 事件负责 `BEGIN` 开始事务；
- `Table_map` 事件映射本次操作涉及的表（表号 98）；
- `Update_rows`（INSERT 对应 `Write_rows`，DELETE 对应 `Delete_rows`）事件写入具体行数据，`-v` 把它们显示成 `### UPDATE ... SET` 的伪 SQL；
- `Xid` 事件负责事务提交（`COMMIT /* xid=... */`）。

这里能看到两个**原稿没有的细节**：一是即使没显式启用 GTID，8.4 也带 `Anonymous_GTID` 事件；二是事件里有 `last_committed` 和 `sequence_number`，这是并行复制用来判断事务能否并发回放的依据（第 43 篇会展开）。5.7 的事件结构类似，但输出里没有这些 GTID 与并行复制字段。

## Binlog 文件结构

binlog 文件由一系列 **Log event** 组成，不同的修改操作对应不同的 event 类型（Query event、Table_map event、Rows event、Xid event 等）。文件开头是 Format_desc 事件记录版本信息，接着是 Previous_gtids，然后依次是各事务的事件。上面 `SHOW BINLOG EVENTS` 的输出就是按 event 逐行列出的。

![Log event 结构](/imgs/mysql/binlog/image-20230303230009532.png)

## 用 Binlog 恢复数据

开启 binlog 后，误删数据时可以用 `mysqlbinlog` 把指定时间点或位置区间的操作重新执行一遍。语法：

```bash
mysqlbinlog [option] filename | mysql -uuser -ppass
```

关键在于定位恢复区间，两对参数：

- `--start-date` / `--stop-date`：按时间点截取；
- `--start-position` / `--stop-position`：按日志位置（pos）截取。

> 恢复多个 binlog 文件时，**编号小的先恢复**，顺序不能乱。

原稿给了一个完整案例：先插入 id=2、3、4 三行，再删除 id=2、把 id=3 改名，最后误执行 `DELETE FROM student WHERE id > 2`。恢复思路是按 `SHOW BINLOG EVENTS` 找到每个事务的起止 pos，然后分段回放——先恢复三条 INSERT，再恢复 DELETE，最后恢复 UPDATE。命令形如：

```bash
mysqlbinlog --start-position=236 --stop-position=1096 \
  --database=dbname binlog.000003 | mysql -uroot -p -v dbname
```

按位置恢复比按时间更精确：一个事务可能几秒内完成，时间点容易把相邻事务也框进去，而 pos 区间能干净地切出单个事务。**位置数字必须来自本机 `SHOW BINLOG EVENTS` 的实际输出**，原稿里的 236、1096 等只是它那台机器的值，不能直接套用。

![误删前的操作](/imgs/mysql/binlog/image-20241209000629974.png)

![误删后](/imgs/mysql/binlog/image-20241209000644551.png)

![查看 binlog events 定位位置](/imgs/mysql/binlog/image-20241209222143940.png)

![按位置恢复数据](/imgs/mysql/binlog/image-20241209225204567.png)

## 删除 Binlog

binlog 会持续增长，需要清理旧文件。三种方式：

- **自动清理**：配置 `binlog_expire_logs_seconds`（8.4）/ `expire_logs_days`（5.7），过期自动删。
- **删除指定文件**：

```sql
PURGE {MASTER | BINARY} LOGS TO 'mysql-bin.000005';   -- 删除该编号之前的
PURGE {MASTER | BINARY} LOGS BEFORE '20261207';      -- 删除该日期之前的
```

- **删除所有并重新编号**：

```sql
RESET MASTER;   -- 清空全部 binlog，序号从 000001 重新开始，慎用
```

> 术语变化：8.0 起官方倾向用 `BINARY` 取代 `MASTER`（如 `PURGE BINARY LOGS`、`RESET BINARY LOGS`），旧的 `MASTER` 写法仍兼容但已弃用；复制相关术语也在做同样的替换，新文章建议用新写法。

![PURGE 删除指定日志](/imgs/mysql/binlog/image-20241209230010707.png)

![RESET MASTER 删除全部](/imgs/mysql/binlog/image-20241209231337360.png)

## Binlog 写入机制

事务执行过程中，binlog 先写进每个线程独占的 **binlog cache**，事务提交时才一次性写入 binlog 文件——因为一个事务的 binlog 不能拆开，无论事务多大都要保证整体写入。cache 大小由 `binlog_cache_size` 控制（本机两版都是 32768 字节），超过就暂存到磁盘。

![binlog 刷盘流程](/imgs/mysql/binlog/image-20241205230740167.png)

写入分两步：`write` 是把日志写进文件系统的 page cache（快，但没落盘），`fsync` 才是真正持久化。时机由 `sync_binlog` 控制：

| 取值 | 行为 | 风险 |
|---|---|---|
| `0` | 每次提交只 write，系统自行决定 fsync | 宕机丢失 page cache 里的 binlog |
| `1` | 每次提交都 fsync | 最安全，性能有代价 |
| `N>1` | 每次提交都 write，累积 N 个事务才 fsync | 宕机最多丢最近 N 个事务的 binlog |

本机两版 `sync_binlog` 都是 `1`。IO 瓶颈场景下可适当调大 N 换性能，但要评估能接受丢失多少事务。

![sync_binlog=0](/imgs/mysql/binlog/image-20241205230820538.png)

![sync_binlog=N](/imgs/mysql/binlog/image-20241205230847185.png)

## Redo Log 与 Binlog 的区别

| 对比项 | Redo Log | Binlog |
|---|---|---|
| 所属层 | InnoDB 存储引擎层 | MySQL Server 层 |
| 日志类型 | 物理日志，记录页的物理修改 | 逻辑日志，记录更新操作 |
| 写入方式 | 固定大小、循环覆盖 | 追加写，写完一个写下一个，不覆盖 |
| 主要用途 | 崩溃后自动恢复事务数据 | 主从复制、数据恢复 |
| crash-safe | 自身具备 | 不具备，需与 redo 配合 |

正是最后一条引出了下一节的问题：redo 和 binlog 是两份独立的日志，写入时机也不同（redo 在事务执行中不断写，binlog 在提交时一次写），崩溃时如果只写了一份，主从数据就会不一致。怎么解决？答案是两阶段提交。

## 本篇小结

- Binlog 是 Server 层逻辑日志，用于复制和恢复；8.0 起默认开启。
- 三种格式：Statement 日志小但可能不一致，Row 精确但日志大，Mixed 折中；默认 Row。
- 事件结构：`Query(BEGIN)` → `Table_map` → `Rows` → `Xid(COMMIT)`；8.4 还带 GTID 与并行复制字段。
- 恢复靠 `mysqlbinlog` 按时间或 pos 截取回放，多文件按编号顺序。
- 写入经 binlog cache，`sync_binlog=1` 最安全。
- 它和 redo log 的一致性，由两阶段提交保证——下一篇详述。
