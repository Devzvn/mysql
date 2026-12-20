---
title: 增删改：INSERT、UPDATE、DELETE 与 REPLACE
section: SQL 基础
order: 8
description: 逐条分析写语句的语法、锁影响与可恢复性。
published: false
---

本文基于 **MySQL 8.4 LTS**，实测输出来自本机 8.4.13（端口 3307）。DML（Data Manipulation Language）用于增删改数据记录：INSERT 插入、UPDATE 更新、DELETE 删除，外加一个 MySQL 特有的 REPLACE。这一篇把每条语句的语法和坑讲清，并从锁和可恢复性的角度理解它们的差异——这些差异在第 5、6 组的事务和日志里会进一步展开。

## 插入：INSERT

先看后续的实验表 tb_courses（课程编号、名称、学分、备注，course_id 自增主键），下面的插入示例都基于它：

![DML 实验表 tb_courses](/imgs/mysql/dml/image-20241116201512718.png)

INSERT 有三种形式：`INSERT ... VALUES`、`INSERT ... SET`、`INSERT ... SELECT`。

### INSERT ... VALUES

最基本的写法，支持单条和多条：

```sql
INSERT INTO tbl(col1, col2) VALUES (v1, v2);              -- 单条
INSERT INTO tbl(col1, col2) VALUES (v1,v2),(v3,v4),...;   -- 多条
```

- 列出列名时，值的顺序和列列表对应，不必和表定义顺序一致；
- 省略列名时，值必须**完整且严格按表定义顺序**——表结构一改（加列、删列、调序）这种写法就错位，所以生产代码强烈建议显式列名；
- **一条 INSERT 写多行比多条 INSERT 快**，减少网络往返和语句解析开销。

![INSERT 单条插入](/imgs/mysql/dml/image-20241116201814942.png)

![INSERT 省略列名](/imgs/mysql/dml/image-20241116201903011.png)

![INSERT 多条插入](/imgs/mysql/dml/image-20241116202016816.png)

字符型的值要用单引号，值里带引号要转义。

### INSERT ... SET

用 `SET` 指定部分列，未指定的列取默认值，比 VALUES 更灵活：

```sql
INSERT INTO tbl SET col1 = v1, col2 = v2;
```

![INSERT SET 插入](/imgs/mysql/dml/image-20241116202104489.png)

### INSERT ... SELECT

把查询结果插入另一张表，常用于数据迁移、归档、复制：

```sql
INSERT INTO target(col1, col2)
SELECT col1, col2 FROM source WHERE ...;
```

结果集的列数和类型必须和目标表一致。这是批量搬数据的高效手段。

![INSERT SELECT 插入](/imgs/mysql/dml/image-20241116202409070.png)

## 更新：UPDATE

```sql
UPDATE tbl
SET col1 = v1, col2 = v2
[WHERE 条件]
[ORDER BY ...] [LIMIT 行数];
```

`SET` 里多列用逗号分隔，值可以是表达式或用 `DEFAULT` 取默认值。`WHERE` 限定要改的行——**不带 WHERE 会改全表**，这是新手最危险的操作之一。执行前先用同样的 WHERE 跑一遍 `SELECT COUNT(*)` 确认影响范围。

![UPDATE 全表更新](/imgs/mysql/dml/image-20241116202615106.png)

![UPDATE 带 WHERE 更新](/imgs/mysql/dml/image-20241116202642907.png)

UPDATE 会加**行锁**（第 32 篇），在高并发下要注意锁竞争和死锁。

## 删除：DELETE 与 TRUNCATE

```sql
DELETE FROM tbl [WHERE 条件] [ORDER BY ...] [LIMIT 行数];
```

同样，**不带 WHERE 删全表**。DELETE 逐行删除，属于 DML，可回滚（第 34 篇事务），删完不重置自增计数器。

![DELETE 按条件删除](/imgs/mysql/dml/image-20241116202718598.png)

![DELETE 删除全部](/imgs/mysql/dml/image-20241116202746172.png)

TRUNCATE 用于清空整表：

```sql
TRUNCATE [TABLE] tbl;
```

它属于 DDL，直接丢表重建，不可回滚，且**重置自增计数器**。本机实测对比：

```sql
DELETE FROM t_emp;
INSERT INTO t_emp(name) VALUES('a');
SELECT MAX(id) AS after_delete FROM t_emp;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>+--------------+
| after_delete |
+--------------+
|            6 |   ← DELETE 后自增继续
+--------------+</code></pre>
</div>

```sql
TRUNCATE t_emp;
INSERT INTO t_emp(name) VALUES('b');
SELECT MAX(id) AS after_truncate FROM t_emp;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>+---------------+
| after_truncate|
+---------------+
|             1 |   ← TRUNCATE 后自增重置
+---------------+</code></pre>
</div>

![TRUNCATE 清空表](/imgs/mysql/dml/image-20241116202915505.png)

### DELETE / TRUNCATE / DROP 怎么选

| 对比项 | DELETE | TRUNCATE | DROP |
|---|---|---|---|
| 类型 | DML | DDL | DDL |
| 删除方式 | 逐行 | 丢表重建 | 删表结构 |
| 可回滚 | 是 | 否 | 否 |
| WHERE 条件 | 支持 | 不支持 | 不支持 |
| 自增计数器 | 不重置 | 重置 | 表都没了 |
| 返回删除行数 | 是 | 否（返回 0） | 否 |
| 速度 | 慢 | 快 | 快 |

一句话：**不用这张表用 DROP，保留表但清空用 TRUNCATE，删部分用 DELETE**。

## REPLACE：MySQL 特有的"先删后插"

REPLACE 是 MySQL 的扩展语法：插入时如果主键或唯一键冲突，先删旧行再插新行；不冲突就直接插。

```sql
REPLACE INTO tbl(id, name) VALUES (1, 'Alice');
```

它看起来像"有则更新、无则插入"，但语义是**删除+插入**，不是 UPDATE：删除时会触发 DELETE 触发器、可能级联删除外键行、自增 id 会重新分配。需要真正的"冲突则更新"应该用 `INSERT ... ON DUPLICATE KEY UPDATE`——它原地更新，不删行，副作用小得多。这是原稿没覆盖、但 8.4 实践中更推荐的写法。

## 写语句的锁与可恢复性

从机制角度看，三条写语句的差异贯穿全书：

- **锁**：INSERT/UPDATE/DELETE 都是 DML，在 InnoDB 里加行锁，事务提交才释放；TRUNCATE/DROP 是 DDL，要拿元数据锁（MDL），会阻塞整张表的访问。
- **可恢复性**：DML 在事务里可以 ROLLBACK（第 34 篇）；DDL 的 TRUNCATE/DROP 无法回滚，误删只能靠备份 + binlog 时间点恢复（第 46 篇）。
- **日志**：INSERT/UPDATE/DELETE 会写 redo（保证崩溃恢复）和 binlog（保证复制）；这条写链路在第 35、36 篇详述。

写生产数据前想清楚三件事：WHERE 范围对不对、要不要放进事务、误删了能不能恢复。

## 小结

DML 四条语句各有定位：INSERT 三种形式覆盖单条、部分列、批量搬迁；UPDATE 和 DELETE 务必带 WHERE；TRUNCATE 快但不可回滚且重置自增；REPLACE 是删除+插入，多数场景该用 `ON DUPLICATE KEY UPDATE`。语法之外，记住 DML 可回滚加行锁、DDL 不可回滚加元数据锁——这是理解后续事务、锁、日志章节的起点。

下一篇讲单表查询，把 SELECT 的完整形态和逻辑执行顺序梳理清楚。
