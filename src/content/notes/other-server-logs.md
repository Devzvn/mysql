---
title: 其他日志：错误日志、通用查询日志与中继日志
section: 日志与恢复
order: 40
description: 分清服务器层日志与复制、诊断相关日志。
published: false
---

本文基于 **MySQL 8.4 LTS**，与 5.7 的差异单独标注；文中实测输出来自本机 8.4.13（端口 3307）与 5.7.44（端口 3308）。

前面几篇讲的三份日志（redo、undo、binlog）都在事务与恢复的主链路上。这一篇收尾，看几份"辅助"日志：**错误日志**记录服务器运行过程中的问题，排障时第一个看它；**通用查询日志**记录收到的每一条 SQL，用于还原操作现场，但开销大、平时不开；**中继日志**只在从库上存在，是复制链路的一环。慢查询日志已经在第 29 篇讲过，这里不再重复。

## 错误日志（error log）

错误日志记录 MySQL 启动和关闭过程、运行中的严重错误、异常退出等信息。它**默认开启且无法彻底关闭**——这是它和通用查询日志最大的不同。

默认情况下错误日志存在数据目录里，文件名一般是 `hostname.err`。可以通过 `log_error` 指定路径：

```ini
[mysqld]
log-error=/path/to/mysqld.log
```

修改配置后需重启生效。查看当前路径：

```sql
SHOW VARIABLES LIKE 'log_err%';
```

本机两版实测。MySQL 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>log_error           = stderr
log_error_verbosity = 2</code></pre>
</div>

MySQL 5.7.44：

<div class="run-result">
<p>运行结果</p>
<pre><code>log_error           = stderr
log_error_verbosity = 3</code></pre>
</div>

因为本机两个实例是用 `--console` 前台方式启动的，错误日志直接输出到标准错误（stderr），所以查不到 `.err` 文件——这是启动方式决定的，不是没开日志。正常以服务方式安装时，`log_error` 会指向数据目录里的具体文件。

`log_error_verbosity` 控制记录详细程度：1=ERROR，2=ERROR+WARNING（8.4 默认），3=再加 INFORMATION（5.7 默认）。排障时可以适当调高以获取更多信息。

错误日志是纯文本，可以直接用文本编辑器查看。清理时先确认新的日志文件位置，再手动删除旧文件，或用：

```bash
mysqladmin -uroot -p flush-logs
```

> 8.4 起错误日志还引入了按组件过滤等增强，但对日常排障而言，记住"出问题先看 error log"就够用了。

![查看错误日志路径](/imgs/mysql/other-server-logs/image-20241208234130399.png)

![刷新错误日志](/imgs/mysql/other-server-logs/image-20241208234420427.png)

## 通用查询日志（general query log）

通用查询日志记录服务器收到的**所有操作**：连接与断开、每条 SQL 指令等。它主要用于**还原操作现场**——当数据出现异常、需要追溯"当时到底执行了什么"时非常有用。

原稿给了一个典型场景：用户微信支付后回调延迟未入库，又用支付宝付了一次，晚到的微信回调覆盖了记录，最终库里只有一条支付记录却收到两笔钱。查通用查询日志，按时间线还原三次操作，才定位到是回调覆盖问题。这类问题用慢日志、binlog 都查不出来，只有通用查询日志能给出完整线索。

### 开启与关闭

查看当前状态：

```sql
SHOW VARIABLES LIKE '%general%';
```

本机两版默认都是 `general_log=OFF`，日志文件名默认是数据目录下的 `hostname.log`。

![查看通用日志状态](/imgs/mysql/other-server-logs/image-20241208233549769.png)

两种方式开启：

```ini
# 方式一：配置文件，永久生效，需重启
[mysqld]
general_log=ON
general_log_file=/path/to/general.log
```

```sql
-- 方式二：运行时，立即生效，重启后失效
SET GLOBAL general_log=ON;
SET GLOBAL general_log_file='/path/to/general.log';
```

关闭时把 `general_log` 设为 `OFF` 或改回配置并重启。

![开启后的状态](/imgs/mysql/other-server-logs/image-20241208233609537.png)

### 实测：日志里记录了什么

本机在 8.4.13 上临时开启通用日志、执行一条查询、再关闭：

```sql
SET GLOBAL general_log=ON;
SELECT 'probe from log lab' AS marker;
SET GLOBAL general_log=OFF;
```

日志文件的实际内容：

<div class="run-result">
<p>运行结果</p>
<pre><code>D:\software\mysql-8.4.13\bin\mysqld.exe, Version: 8.4.13 (MySQL Community Server - GPL). started with:
TCP Port: 3307, Named Pipe: MySQL
Time                 Id Command    Argument
2026-12-17T15:10:18.436679Z   45  Query  SELECT 'probe from log lab' AS marker
2026-12-17T15:10:18.436833Z   45  Query  SET GLOBAL general_log=OFF</code></pre>
</div>

每一行有时间戳、连接 ID、命令类型（Query）和具体的 SQL。这正是它用于还原现场的价值。

![查看通用日志内容](/imgs/mysql/other-server-logs/image-20241208233657485.png)

### 代价与清理

通用查询日志记录每一条语句，**开销很大且增长极快**，一般不常开，只在排障窗口临时打开，问题定位后立即关闭。数据操作频繁时它会占用大量磁盘空间，清理方式：手动删除日志文件（先关日志或刷新），或用 `mysqladmin flush-logs` 生成新文件。

![停止通用日志](/imgs/mysql/other-server-logs/image-20241208233715451.png)

## 中继日志（relay log）

中继日志**只存在于主从复制的从库上**，是复制链路的中间环节。从库上的 IO 线程从主库读取 binlog 事件，写入本地的中继日志；SQL 线程再从中继日志读取并回放，从而让从库数据与主库保持一致。第 41 篇会完整讲复制链路，这里只说明日志本身的形态。

中继日志默认保存在从库的数据目录，文件名格式是 `从库名-relay-bin.序号`，另有一个 `从库名-relay-bin.index` 索引文件定位当前使用的中继日志。它的格式和 binlog 相同，可以用 `mysqlbinlog` 查看。

一个中继日志片段：

<div class="run-result">
<p>运行结果</p>
<pre><code>SET TIMESTAMP=1618558728 /*!*/;
BEGIN
# at 950
#210416 15:38:48 server id 1  end_log_pos 832  Table_map: `db`.`t` mapped to number 91
# at 1000
#210416 15:38:48 server id 1  end_log_pos 872  Delete_rows: table id 91 flags: STMT_END_F
# at 1040</code></pre>
</div>

其中 `server id 1` 指主服务器，说明主库对表做了一次删除。中继日志回放完成后，不再需要的文件会被 SQL 线程自动清理（由 `relay_log_purge` 控制）。

### 一个易踩的坑

如果从库宕机后重装了系统、主机名变了，而中继日志文件名里带着原来的主机名，恢复时就可能读不到旧的中继日志，看起来像"日志文件损坏"，其实是名字对不上。解决办法是把从库主机名改回原来的，或在配置里显式指定固定的 relay log 文件名，避免依赖主机名。

## 本篇小结

| 日志 | 归属 | 默认状态 | 主要用途 |
|---|---|---|---|
| 错误日志 | Server 层 | 开启，不可关 | 记录启动/关闭与严重错误，排障第一入口 |
| 通用查询日志 | Server 层 | 关闭 | 记录所有 SQL，还原操作现场；开销大，临时开 |
| 中继日志 | 从库复制链路 | 从库开启复制后产生 | 暂存主库 binlog，供 SQL 线程回放 |
| 慢查询日志 | Server 层 | 可开 | 定位慢 SQL（第 29 篇） |

至此，"日志与恢复"这一组五篇全部完成：redo log 保证持久性，undo log 保证原子性与 MVCC，binlog 支撑复制与恢复，两阶段提交让 redo 与 binlog 对上，本篇补齐其余服务器日志。下一组进入"复制与高可用"。
