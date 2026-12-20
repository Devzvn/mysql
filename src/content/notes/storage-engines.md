---
title: 存储引擎：InnoDB、MyISAM、Memory 与 CSV 的位置
section: 存储引擎
order: 17
description: 比较常见引擎的事务、锁、索引与适用场景。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。

存储引擎（Storage Engine）是 MySQL 区别于其他数据库的一个关键设计：它位于 Server 层之下，负责数据的存储与提取，是可插拔的（Pluggable）。同一个实例里，不同的表可以选择不同的引擎，各有一套物理存储结构与读写方式。理解引擎，是理解后面 InnoDB 架构、索引、事务、锁的前提。

## 存储引擎是什么

MySQL 的分层架构自顶向下大致是：网络连接层 → 服务层（连接管理、解析、优化、执行）→ 存储引擎层 → 系统文件层。服务层通过一套统一的接口与存储引擎通信，接口屏蔽了不同引擎之间的差异。也就是说，优化器生成执行计划后，真正去读写数据的，是表所对应的那个引擎。

用 `SHOW ENGINES` 可以看到当前实例支持哪些引擎：

![SHOW ENGINES 输出](/imgs/mysql/storage-engines/image-20241207191703453.png)

本机 8.4.13 的输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>Engine	Support	Comment	Transactions	XA	Savepoints
MEMORY	YES	Hash based, stored in memory, useful for temporary tables	NO	NO	NO
MRG_MYISAM	YES	Collection of identical MyISAM tables	NO	NO	NO
CSV	YES	CSV storage engine	NO	NO	NO
FEDERATED	NO	Federated MySQL storage engine	NULL	NULL	NULL
PERFORMANCE_SCHEMA	YES	Performance Schema	NO	NO	NO
MyISAM	YES	MyISAM storage engine	NO	NO	NO
InnoDB	DEFAULT	Supports transactions, row-level locking, and foreign keys	YES	YES	YES
ndbinfo	NO	MySQL Cluster system information storage engine	NULL	NULL	NULL
BLACKHOLE	YES	/dev/null storage engine (anything you write to it disappears)	NO	NO	NO
ARCHIVE	YES	Archive storage engine	NO	NO	NO
ndbcluster	NO	Clustered, fault-tolerant tables	NULL	NULL	NULL</code></pre>
</div>

`Support` 为 `DEFAULT` 的是 InnoDB；`Transactions` 一列只有 InnoDB 是 `YES`。`FEDERATED` 显示 `NO`，说明它默认未启用。5.5 之前 MySQL 默认引擎是 MyISAM，从 5.5 起改为 InnoDB，本机 8.4 与 5.7 的默认引擎都是 InnoDB。

MySQL 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>default_engine
InnoDB</code></pre>
</div>

MySQL 5.7.44：

<div class="run-result">
<p>运行结果</p>
<pre><code>default_engine
InnoDB</code></pre>
</div>

各引擎的特性对比可以概括为一句话：InnoDB 全面，MyISAM 轻快，Memory 极速但易失，CSV 便于交换，Archive 只进少查。

![各存储引擎特性对比](/imgs/mysql/storage-engines/image-20230303222210637.png)

## 主要引擎逐个看

### InnoDB：默认的事务型引擎

InnoDB 是 MySQL 的默认事务型引擎，设计目标是处理大量短期事务，保证事务的完整提交与回滚，并具备自动崩溃恢复能力。除了纯读场景，只要有更新、删除操作，或者需要事务、外键、行级锁，就应该优先选它。除非有非常特殊的理由，否则不要换引擎。

数据文件方面，从 5.6.6 起默认启用独立表空间，每张 InnoDB 表对应一个 `.ibd` 文件，存放数据与索引。5.7 及更早版本还有 `.frm` 存储表结构；**从 8.0 起 `.frm` 被取消**，表结构的元数据（SDI，Serialized Dictionary Information）直接写进 `.ibd`，数据字典统一放在 `mysql.ibd` 里。这一点在数据目录一篇会展开。

相比 MyISAM，InnoDB 的写处理效率略低、占用磁盘更多，因为它不仅缓存索引，还要缓存真实数据，对内存要求更高——但这个代价换来的是事务安全和崩溃恢复，绝大多数业务值得。

### MyISAM：非事务型、以读为主

MyISAM 提供全文索引、压缩、空间函数（GIS）等特性，但**不支持事务、行级锁和外键**，崩溃后无法安全恢复。它是 5.5 之前的默认引擎，优势是访问速度快，适合以 SELECT、INSERT 为主、对事务完整性没有要求的只读或读多写少场景。

它还有一个特点：对 `count(*)` 有额外常数存储，不带 WHERE 的全表计数很快。文件由三部分组成：`.frm`（表结构，8.0 起改为 `.sdi`）、`.MYD`（数据，MYData）、`.MYI`（索引，MYIndex）。

### Memory：内存表

Memory 用内存作为逻辑介质，响应速度极快，但 `mysqld` 崩溃时数据会丢失。它同时支持 HASH 索引和 B+ 树索引，要求存储的数据是定长格式，BLOB、TEXT 这类变长类型不可用。表大小受 `max_heap_table_size`（默认 16MB）和建表时的 `MAX_ROWS` 限制。

适合三类场景：数据量小且访问极频繁、临时且必须立即可用、数据丢了也无所谓的中间结果。由于易失，选用时要格外谨慎。

### CSV：逗号分隔的文本表

CSV 引擎把数据以逗号分隔的文本存储，适合做数据交换的中间表。由于文件格式限制，所有列必须显式指定 `NOT NULL`，且不支持索引和分区。本机实测建一张 CSV 表并插入两行：

```sql
CREATE TABLE t_csv(i INT NOT NULL, c CHAR(10) NOT NULL) ENGINE=CSV;
INSERT INTO t_csv VALUES(1,'one'),(2,'two');
SELECT * FROM t_csv;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>i	c
1	one
2	two</code></pre>
</div>

除了 `.CSV` 数据文件，还会生成 `.CSM` 元文件记录表状态与行数；8.0 起又多了 `.sdi` 表结构文件。

![CSV 建表后的元文件](/imgs/mysql/storage-engines/image-20241207191935756.png)

CSV 文件内容是纯文本，可以直接用记事本查看，也能被 Excel 等电子表格软件读取甚至写回——这正是它作为交换格式的用武之地。

![CSV 文件的文本内容](/imgs/mysql/storage-engines/image-20241207191957444.png)

![用 Excel 打开 CSV 表](/imgs/mysql/storage-engines/image-20241201183946431.png)

### Archive 与其他引擎

Archive 用于数据归档，只支持 INSERT 和 SELECT，压缩存储，适合海量历史数据的低成本保存。

![Archive 引擎功能表](/imgs/mysql/storage-engines/image-20220616124743732.png)

此外还有几个引擎值得知道：

- **BLACKHOLE**：黑洞，写入的数据全部丢弃，常用于复制链路里的中转或语法测试。
- **MRG_MyISAM**：把多个结构相同的 MyISAM 表组合成一张逻辑表。
- **FEDERATED**：访问远端 MySQL 表，本机 8.4 默认禁用，实践中也因兼容性问题少用。
- **NDB**：MySQL Cluster 分布式集群专用引擎。
- **PERFORMANCE_SCHEMA**：用于存放性能监控数据，用户不能像普通表那样建它。

## InnoDB 与 MyISAM 的对比

这是最常被问到的一组对比，从六个维度看：

| 维度 | InnoDB | MyISAM |
|---|---|---|
| 事务与外键 | 支持，具备安全性和完整性 | 不支持 |
| 锁机制 | 行级锁，基于索引加锁 | 表级锁 |
| 索引结构 | 聚簇索引，索引与记录一起存 | 非聚簇索引，索引与记录分离 |
| 并发能力 | 行锁 + MVCC，高并发友好 | 表锁，读写互相阻塞 |
| 崩溃恢复 | 支持 | 不支持 |
| 文件组成 | `.ibd`（8.0 起含 SDI） | `.MYD` + `.MYI` + `.sdi` |

![InnoDB 与 MyISAM 的文件结构对比](/imgs/mysql/storage-engines/image-20230303222409378.png)

选型的原则很直接：需要事务、有并发修改、数据一致性要求高、更新频繁——选 InnoDB；纯读、修改极少、能接受崩溃后不可恢复——MyISAM 才有一席之地。**在绝大多数情况下，推荐 InnoDB。** 从 8.0 起数据字典完全由 InnoDB 管理，MyISAM 在系统层面已经边缘化，新项目几乎没有理由再选它。

## 查看与设置存储引擎

### 查看当前引擎

```sql
SHOW VARIABLES LIKE '%storage_engine%';
SELECT @@default_storage_engine;
```

![查看默认存储引擎](/imgs/mysql/storage-engines/image-20241207192047750.png)

### 修改默认引擎

会话级临时修改可以用 `SET DEFAULT_STORAGE_ENGINE`，永久修改要写进配置文件并重启：

```ini
[mysqld]
default-storage-engine=MyISAM
```

![修改默认存储引擎](/imgs/mysql/storage-engines/image-20241207192233506.png)

### 为单张表指定引擎

建表时用 `ENGINE=` 显式指定，这是最推荐的做法——不依赖实例默认值，意图清晰：

```sql
CREATE TABLE engine_demo_table (
  id INT PRIMARY KEY,
  age INT
) ENGINE = MyISAM;

SHOW CREATE TABLE engine_demo_table\G
```

![建表时指定存储引擎](/imgs/mysql/storage-engines/image-20241207192308283.png)

已经建好的表可以用 `ALTER TABLE ... ENGINE=` 转换。注意对于大表，这会重建整张表并可能长时间锁表，生产环境要评估影响：

```sql
ALTER TABLE engine_demo_table ENGINE = InnoDB;
```

![修改已有表的存储引擎](/imgs/mysql/storage-engines/image-20241207192338391.png)

## 小结

- 存储引擎是可插拔的，同一实例里不同表可以选不同引擎；8.4 默认且推荐 InnoDB。
- InnoDB 提供事务、行锁、外键与崩溃恢复；MyISAM 只有表锁、速度快但不安全；Memory 快而易失；CSV 便于交换；Archive 适合归档。
- 8.0 起 `.frm` 被取消，表结构信息以 SDI 形式写进 `.ibd`，数据字典收敛到 `mysql.ibd`。
- 用 `SHOW ENGINES` 看支持情况，用 `ENGINE=` 为表显式指定引擎。

下一篇起，我们深入默认引擎 InnoDB，先看它的整体架构与后台线程模型。
