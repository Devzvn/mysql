---
title: 分区表：Range、List、Hash、Key 与分区裁剪
section: 存储引擎
order: 22
description: 按分区类型与裁剪条件设计大表，并识别分区限制。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机实测版本 8.4.13）写作，涉及历史差异时与 **MySQL 5.7.44** 对照。

前面几篇都在讲"一张表内部怎么存"，这篇反过来讲"一张大表怎么拆开存"。当单表数据量大到影响管理（备份慢、清理慢、查询慢）时，分区表（Partitioning）是一种把数据按规则分散到多个物理位置、但逻辑上仍是一张表的方案。

## 什么是分区表

分区表按照某种规则，把同一张表的数据分段存储到多个位置。物理上是多个文件，逻辑上仍是一张表，增删改查的操作方式不变——数据库会自动根据分区规则找到对应分区执行操作。

MySQL 从 5.1.3 起支持分区。**在 8.x 中只有 InnoDB 和 NDB 两个引擎支持分区**（本机 `SHOW ENGINES` 里 MyISAM 等引擎不支持）。另外，8.0 起 `have_partitioning` 系统变量被移除（分区成为内置能力，无需再判断），本机查询它直接报 `Unknown system variable`。

![分区表的好处](/imgs/mysql/partitioning/image-20200509085946925.png)

分区的好处主要有三点：

- **提升查询性能**：当查询条件命中分区键时，只需扫描相关分区（分区裁剪），而不是全表。
- **便于管理**：可以按分区做备份、删除、优化。比如按月分区后，删一个月的数据只需 `DROP PARTITION`，比 `DELETE` 快得多。
- **分散 IO**：分区可落在不同磁盘，改善吞吐。

![分区的四种类型](/imgs/mysql/partitioning/image-20200509090011472.png)

## 四种分区类型

MySQL 支持 Range、List、Hash、Key 四种，其中 Range 最常用。

### Range 分区

基于连续区间分配分区，用 `VALUES LESS THAN` 定义上界。本机 8.4.13 实测建一张按年龄分区的表：

```sql
CREATE TABLE t_range(
  id INT NOT NULL, name VARCHAR(30), age INT,
  PRIMARY KEY(id, age)
) ENGINE=InnoDB
PARTITION BY RANGE(age)(
  PARTITION p1 VALUES LESS THAN(20),
  PARTITION p2 VALUES LESS THAN(40),
  PARTITION p3 VALUES LESS THAN(60),
  PARTITION p4 VALUES LESS THAN MAXVALUE
);
```

注意主键里必须包含分区键 `age`——这是 InnoDB 分区表的硬性要求（所有唯一键都必须包含分区列），否则建表报错。原稿示例 `PRIMARY KEY(id, age)` 是对的，这里保持了这一点。

![Range 分区表结构](/imgs/mysql/partitioning/image-20200515170527668.png)

![Range 分区的文件](/imgs/mysql/partitioning/image-20200515170540806.png)

### List 分区

基于离散值集合匹配，用 `VALUES IN` 定义：

```sql
CREATE TABLE t_list(
  id INT NOT NULL, province INT,
  PRIMARY KEY(id, province)
) PARTITION BY LIST(province)(
  PARTITION p1 VALUES IN (1,3,5,7,9),
  PARTITION p2 VALUES IN (2,4,6,8,10),
  PARTITION p3 VALUES IN (11,12,13,14,15)
);
```

适合省份、状态码这类取值有限且明确的字段。

### Hash 分区

基于用户定义表达式的返回值取模分配，用 `PARTITIONS n` 指定分区数：

```sql
CREATE TABLE t_hash(
  id INT NOT NULL, birthday DATE,
  PRIMARY KEY(id, birthday)
) PARTITION BY HASH(YEAR(birthday)) PARTITIONS 5;
```

### Key 分区

类似 Hash，但哈希函数由 MySQL 系统产生，只需指定列名：

```sql
CREATE TABLE t_key(
  id INT NOT NULL, age INT,
  PRIMARY KEY(id, age)
) PARTITION BY KEY(age) PARTITIONS 5;
```

## 分区验证与裁剪

分区表最重要的性能特征是**分区裁剪（Partition Pruning）**：查询条件带上分区键时，优化器只扫描匹配的分区。本机实测插入四行后看 `EXPLAIN`：

```sql
INSERT INTO t_range VALUES(1,'a',15),(2,'b',30),(3,'c',45),(4,'d',70);
EXPLAIN SELECT * FROM t_range WHERE age=30;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>id	select_type	table	partitions	type	rows	Extra
1	SIMPLE	t_range	p2	ALL	1	Using where</code></pre>
</div>

```sql
EXPLAIN SELECT * FROM t_range WHERE name='b';
```

<div class="run-result">
<p>运行结果</p>
<pre><code>id	select_type	table	partitions	type	rows	Extra
1	SIMPLE	t_range	p1,p2,p3,p4	ALL	4	Using where</code></pre>
</div>

第一条按 `age=30` 查，`partitions` 列只有 `p2`——只扫一个分区；第二条按 `name` 查（非分区键），`partitions` 列是 `p1,p2,p3,p4`——四个分区全扫。这直观说明：**查询条件必须命中分区键，才能享受裁剪；否则分区反而带来额外开销。**

![分区裁剪验证：按分区键查询](/imgs/mysql/partitioning/image-20200515212231997.png)

![分区裁剪验证：非分区键查询](/imgs/mysql/partitioning/image-20200515212204087.png)

![EXPLAIN 中的 partitions 列](/imgs/mysql/partitioning/image-20200515212347562.png)

## 分区的常用操作

```sql
-- 新增分区
ALTER TABLE t_range ADD PARTITION (PARTITION p5 VALUES LESS THAN MAXVALUE);

-- 删除分区（分区内数据一并删除）
ALTER TABLE t_range DROP PARTITION p5;

-- 对已有表重新分区
ALTER TABLE t PARTITION BY RANGE(age)(...);

-- 移除分区（保留数据，只是不再分区）
ALTER TABLE t REMOVE PARTITIONING;
```

`DROP PARTITION` 是分区管理最快的清理手段——直接删物理文件，比 `DELETE FROM ... WHERE` 逐行删除并产生大量 Undo 高效得多。这也是按时间分区后滚动删除历史数据的标准做法。

## 限制与注意点

分区很有用，但不是银弹，8.4 下要注意：

- **唯一键必须包含分区键**：主键、唯一索引都必须包含所有分区列，否则建表失败。这限制了分区键的选择。
- **只有 InnoDB/NDB 支持**：MyISAM 等在 8.x 不支持分区。
- **分区键要匹配查询模式**：如果大多数查询都不带分区键，分区不仅没收益，还会因分区数带来额外开销。
- **分区数不宜过多**：过多分区会增加打开文件数和元数据管理成本。
- **NULL 值处理**：MySQL 分区把 NULL 当作小于任何非 NULL 值，Range 分区会放进最低分区，List 分区要显式定义 NULL 值的分区。
- **与分库分表的区别**：分区是单实例内的物理拆分，对应用透明；分库分表是跨实例的分布式拆分，通常需要中间件或大量改造。分区不能替代分库分表解决单机容量天花板。

## 小结

- 分区表把一张大表按规则拆到多个物理位置，逻辑上仍是一张表；8.x 只有 InnoDB/NDB 支持。
- 四种类型：Range（连续区间）、List（离散集合）、Hash（表达式取模）、Key（系统哈希），Range 最常用。
- 查询条件命中分区键才能触发分区裁剪，只扫相关分区；否则全分区扫描。用 `EXPLAIN` 的 `partitions` 列验证。
- 唯一键必须包含分区键；`DROP PARTITION` 是高效的历史数据清理手段。
- 分区是实例内拆分，与分库分表不同；查询不带分区键时分区反而有开销。

至此，存储引擎组六篇全部完成。往后是"索引与查询优化"组，我们从索引与 B+ 树开始。
