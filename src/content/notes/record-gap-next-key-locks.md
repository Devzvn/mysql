---
title: 锁（二）：记录、间隙、临键锁与加锁规则
section: 事务与锁
order: 34
description: 把记录锁、间隙锁与临键锁落到具体 SQL 的加锁范围。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）的 InnoDB，与 **5.7.44** 的差异单独标注。本篇所有锁信息都用本机 `performance_schema.data_locks` 实测取得（8.4 在 3307 端口），并给出 5.7 的对照查询方式。

上一篇说 InnoDB 的行锁有三种算法。这一篇把它们落到具体 SQL 上：一条语句到底锁住了哪些行、哪些间隙，为什么同样的查询换个索引结果就不同。

## 三种行锁算法

### 记录锁（Record Locks）

记录锁只锁一条记录，官方类型是 `LOCK_REC_NOT_GAP`。上一篇实验表里给 id=8 的记录加记录锁，只锁这一行，不影响周围数据。

![记录锁只锁 id=8](/imgs/mysql/record-gap-next-key-locks/image-20220713164811567.png)

本机实测：开启事务执行 `SELECT * FROM t_student WHERE id=8 FOR UPDATE`，在另一个会话查锁信息：

<div class="run-result">
<p>运行结果</p>
<pre><code>ENGINE   OBJECT_NAME  LOCK_TYPE  LOCK_MODE       LOCK_STATUS  LOCK_DATA
INNODB   t_student    TABLE      IX              GRANTED      NULL
INNODB   t_student    RECORD     X,REC_NOT_GAP   GRANTED      8</code></pre>
</div>

`X,REC_NOT_GAP` 就是 X 型的记录锁：`X` 表示排他，`REC_NOT_GAP` 表示"只锁记录、不锁间隙"。查询 `LOCK_DATA` 是 8，明确只锁了 id=8 这一行。

记录锁有 S 型和 X 型：一个事务加了 S 型记录锁，其他事务还能加 S 锁但不能加 X 锁；加了 X 型记录锁，其他事务的 S 锁和 X 锁都不行。

![记录锁案例](/imgs/mysql/record-gap-next-key-locks/image-20220713164948405.png)

### 间隙锁（Gap Locks）

RR 隔离级别下解决幻读有两条路：MVCC 和加锁。加锁方案的难题是——第一次读取时幻影记录还不存在，没法给不存在的行加记录锁。InnoDB 于是设计了间隙锁，官方类型 `LOCK_GAP`，锁住索引记录之间的开区间。

给 id=8 的记录加间隙锁，意味着不允许别的事务在 id=8 **前面**的间隙插入新记录，也就是 (3, 8) 区间不允许插入。另一个事务想插入 id=4，定位到它的下一条记录是 id=8，发现该记录上有间隙锁，插入就被阻塞，直到持锁事务提交。

![间隙锁锁住 (3,8)](/imgs/mysql/record-gap-next-key-locks/image-20220713171650888.png)

间隙锁有几点必须记住：

- **间隙锁的提出只为防止幻影记录插入**。
- 虽然有"共享间隙锁""独占间隙锁"的说法，但两者**作用完全相同**。
- 对一条记录加间隙锁，**不会阻止**其他事务对这条记录加记录锁或继续加间隙锁——间隙锁之间不冲突。

一个反直觉的例子：

```sql
-- Session1
SELECT * FROM t_student WHERE id=5 LOCK IN SHARE MODE;  -- id=5 不存在，加间隙锁 (3,8)
-- Session2
SELECT * FROM t_student WHERE id=5 FOR UPDATE;          -- 也在 (3,8) 加间隙锁
```

Session2 不会被阻塞。因为表里没有 id=5，两个会话加的都是间隙锁 (3,8)，而间隙锁彼此兼容。

本机实测这个场景，`LOCK_MODE` 显示为 `X,GAP`：

<div class="run-result">
<p>运行结果</p>
<pre><code>ENGINE   OBJECT_NAME  LOCK_TYPE  LOCK_MODE  LOCK_STATUS  LOCK_DATA
INNODB   t_student    TABLE      IX          GRANTED      NULL
INNODB   t_student    RECORD     X,GAP       GRANTED      8</code></pre>
</div>

`X,GAP` 表示 X 型间隙锁，`LOCK_DATA=8` 指的是"锁住 8 前面的间隙"，不是锁住 8 本身。

对于最后一条记录之后的间隙 (20, +∞)，InnoDB 用页里的伪记录 `Supremum` 来加锁；同理最小记录前有 `Infimum`。要给 (20, +∞) 加间隙锁，就给 id=20 所在页的 Supremum 记录加间隙锁。

![用 Supremum 锁住最大记录后的间隙](/imgs/mysql/record-gap-next-key-locks/image-20220713174108634.png)

```sql
SELECT * FROM t_student WHERE id > 20 LOCK IN SHARE MODE;
-- 用 performance_schema.data_locks 观察（8.0+）
SELECT * FROM performance_schema.data_locks\G
```

![data_locks 中的间隙锁](/imgs/mysql/record-gap-next-key-locks/image-20241210225224897.png)

间隙锁会让同样的语句锁住更大范围，影响并发，也可能造成死锁。经典例子：两个会话都对不存在的 id=5 加间隙锁 (3,8)，然后都去插入 id=5——彼此被对方的间隙锁挡住，形成死锁。这个例子放到"锁（三）"讲。

![间隙锁导致死锁的过程一](/imgs/mysql/record-gap-next-key-locks/image-20241210230036801.png)

![间隙锁导致死锁的过程二](/imgs/mysql/record-gap-next-key-locks/image-20241210230046451.png)

![间隙锁导致死锁的过程三](/imgs/mysql/record-gap-next-key-locks/image-20241210230054382.png)

![间隙锁导致死锁的过程四](/imgs/mysql/record-gap-next-key-locks/image-20241210230104489.png)

### 临键锁（Next-Key Locks）

既想锁住某条记录，又想阻止别的事务在它前面的间隙插入，就用临键锁（Next-Key Lock），官方类型 `LOCK_ORDINARY`。它是记录锁和间隙锁的组合，锁住"记录 + 记录前的间隙"，即一个**左开右闭**区间。RR 下 InnoDB 默认的加锁单位就是临键锁。

给 id=8 加临键锁，锁住的是 (3, 8]。

![临键锁锁住 (3,8]](/imgs/mysql/record-gap-next-key-locks/image-20220713192549340.png)

本机实测范围查询 `SELECT * FROM t_student WHERE id>3 AND id<=15 FOR UPDATE`：

<div class="run-result">
<p>运行结果</p>
<pre><code>ENGINE   OBJECT_NAME  LOCK_TYPE  LOCK_MODE  LOCK_STATUS  LOCK_DATA
INNODB   t_student    TABLE      IX          GRANTED      NULL
INNODB   t_student    RECORD     X           GRANTED      8
INNODB   t_student    RECORD     X           GRANTED      15</code></pre>
</div>

这里 `LOCK_MODE` 只有 `X`（没有 `REC_NOT_GAP` 也没有 `GAP`），就是标准的临键锁，锁住 (3,8] 和 (8,15]。

还有一个概念叫**插入意向锁**（Insert Intention Lock，官方类型 `LOCK_INSERT_INTENTION`）。InnoDB 规定：事务在等待插入时也要在内存生成一个锁结构，表明"想在这个间隙插入，但被挡住了"。插入意向锁本质上是一种间隙锁，**不是**前面说的表级意向锁——尽管名字里都有"意向"。它的特性是：同一间隙内插入不同位置的多条记录时，事务之间互不等待。

![插入意向锁示意](/imgs/mysql/record-gap-next-key-locks/image-20241210230703271.png)

![插入意向锁等待](/imgs/mysql/record-gap-next-key-locks/image-20241210230740478.png)

下面用非唯一索引看临键锁实际锁住了哪些行：

```sql
-- 会话 A
BEGIN;
SELECT * FROM t_extra WHERE id <= 8 AND id > 3 FOR UPDATE;
-- 会话 B：插入 id=4 会被阻塞（在 3-8 之间）
INSERT INTO t_extra VALUES (4, 'd');
-- 会话 B：插入 id=2 可以成功（不在锁范围）
INSERT INTO t_extra VALUES (2, 'b');
```

![非唯一索引临键锁数据](/imgs/mysql/record-gap-next-key-locks/image-20241210230946233.png)

![插入 id=4 被阻塞](/imgs/mysql/record-gap-next-key-locks/image-20241210231018124.png)

![插入 id=4 的等待](/imgs/mysql/record-gap-next-key-locks/image-20241210231030768.png)

![插入 id=2 成功](/imgs/mysql/record-gap-next-key-locks/image-20241210231043078.png)

### 不同索引的加锁行为

以 RR 下的 `UPDATE t SET name='XX' WHERE id=10` 为例，索引不同，加锁范围差异很大：

- **主键（唯一）等值**：只在 id=10 的主键记录上加 X 锁。
- **唯一索引等值**：先在唯一索引加 X 锁，再回表在主键 id=10 加 X 锁。
- **非唯一索引等值**：满足条件的记录和对应主键都加 X 锁，还在相邻间隙加 Gap Lock。
- **无索引**：全表所有行和间隙都加 X 锁——等价于锁表。

![主键加锁](/imgs/mysql/record-gap-next-key-locks/image-20230304140518068.png)

![唯一键加锁](/imgs/mysql/record-gap-next-key-locks/image-20230304140551348.png)

![非唯一键加锁](/imgs/mysql/record-gap-next-key-locks/image-20230304140623001.png)

![无索引加锁](/imgs/mysql/record-gap-next-key-locks/image-20230304140641935.png)

由此得出几条行锁优化建议：

1. 尽量让数据检索走索引，避免无索引导致行锁升级为锁全表；
2. 合理设计索引，缩小锁的范围；
3. 减少不必要的检索条件，避免大范围间隙锁；
4. 控制事务大小，减少锁定资源量和时间；
5. 能用较低隔离级别满足需求时，不必都用 RR。

## 加锁规则（可套用的口诀）

RR 下的临键锁加锁规则可以浓缩成"两个原则、两个优化、一个 bug"。这是分析加锁范围最实用的工具。

1. **原则 1**：加锁的基本单位是临键锁，区间是**前开后闭** `(a, b]`。
2. **原则 2**：查找过程中**访问到的对象才会加锁**。辅助索引上的锁最终都会回表，在主键上也会加锁。
3. **优化 1**：索引上的等值查询，给**唯一索引**加锁时，临键锁退化为**行锁**。
4. **优化 2**：索引上的等值查询，向右遍历时最后一个值**不满足**等值条件，临键锁退化为**间隙锁**。
5. **一个 bug**：唯一索引上的**范围查询**会访问到不满足条件的第一个值为止。

用下面这张表演示（id 主键，c 普通索引）：

```sql
CREATE TABLE t_case (
  id INT NOT NULL PRIMARY KEY,
  c INT DEFAULT NULL,
  d INT DEFAULT NULL,
  KEY idx_c (c)
) ENGINE=InnoDB;
INSERT INTO t_case VALUES (0,0,0),(5,5,5),(10,10,10),(15,15,15),(20,20,20),(25,25,25);
```

下面用 11 个案例把规则落到具体语句。这些案例来自原稿的经典整理，能覆盖绝大多数加锁场景。

### 案例一：唯一索引等值查询（记录不存在）

```sql
SELECT * FROM t_case WHERE id=7 FOR UPDATE;  -- 没有 id=7
```

按原则 1 本该加 (5,10]；按优化 2，等值查询向右遍历到 id=10 不满足条件，退化为间隙锁。最终加锁范围 **(5,10)**。

![案例一](/imgs/mysql/record-gap-next-key-locks/image-20220714134603698.png)

### 案例二：非唯一索引等值查询

```sql
SELECT c FROM t_case WHERE c=5 LOCK IN SHARE MODE;  -- c 是普通索引
```

1. 原则 1：给 (0,5] 加临键锁；
2. c 是非唯一索引，仅访问 c=5 不能停，要向右遍历到 c=10，按原则 2 加 (5,10] 临键锁；
3. 优化 2：等值查询向右遍历到不满足的值，退化为间隙锁 (5,10)；
4. 原则 2：这个查询用**覆盖索引**，不访问主键，所以主键上不加锁——这就是为什么另一个会话的 `UPDATE` 能执行。
5. 但插入 (7,7,7) 会被 (5,10) 间隙锁挡住。

要点：**锁是加在索引上的**。而 `FOR UPDATE` 会认为接下来要改数据，顺带给主键索引满足条件的行加锁；`LOCK IN SHARE MODE` 想达到同样效果，得绕过覆盖索引优化。

![案例二](/imgs/mysql/record-gap-next-key-locks/image-20220714134623052-16577775838551.png)

### 案例三：主键索引范围查询

```sql
SELECT * FROM t_case WHERE id>=10 AND id<11 FOR UPDATE;
```

1. 定位第一个 id=10 的行，本该是 (5,10]，按优化 1 主键等值退化成行锁，只锁 id=10；
2. 范围查询继续向后，找到 id=15 停下，加临键锁 (10,15]。

最终锁：id=10 行锁 + (10,15] 临键锁。注意"首次定位 id=10 用等值规则，向右扫描用范围规则"。

![案例三](/imgs/mysql/record-gap-next-key-locks/image-20220714134742049.png)

### 案例四：非唯一索引范围查询

```sql
SELECT * FROM t_case WHERE c>=10 AND c<13 FOR UPDATE;  -- c 非唯一
```

用 c=10 定位时加 (5,10]，因为 c 是非唯一索引，没有优化 1，不退化为行锁；继续扫到 c=15 才停，加 (10,15]。最终是 (5,10] 和 (10,15] 两个临键锁。

![案例四](/imgs/mysql/record-gap-next-key-locks/image-20220714134822160.png)

### 案例五：唯一索引范围查询的 bug

```sql
SELECT * FROM t_case WHERE id>10 AND id<15 FOR UPDATE;
```

按规则本该只锁 (10,15]，且扫到 id=15 就停。但实现上 InnoDB 会扫到第一个不满足条件的 id=20，于是 (15,20] 也被锁上——多锁了一行。

![案例五](/imgs/mysql/record-gap-next-key-locks/image-20220714134846740.png)

### 案例六：非唯一索引上存在相同值

先插入 `INSERT INTO t_case VALUES (30,10,30)`，此时有两条 c=10 的记录（id=10 和 id=30），它们之间也有间隙。用 `DELETE FROM t_case WHERE c=10` 验证（DELETE 加锁逻辑与 `FOR UPDATE` 相同）：

- 访问第一个 c=10 记录，加 (5,10] 临键锁；
- c 非唯一，继续向右到 (c=15,id=15) 才停，按优化 2 退化为间隙锁 (10,15)。

最终在索引 c 上的加锁是 (c=5,id=5) 到 (c=15,id=15) 之间，两端都是开区间（虚线），这两行本身没有锁。

![案例六](/imgs/mysql/record-gap-next-key-locks/image-20220714134923414.png)

![案例六加锁范围](/imgs/mysql/record-gap-next-key-locks/image-20220714134945012.png)

### 案例七：LIMIT 减少加锁范围

```sql
DELETE FROM t_case WHERE c=10 LIMIT 2;
```

表里 c=10 恰好只有两条，加不加 LIMIT 删除效果一样，但**加锁范围不同**：加了 LIMIT 2，遍历到第二条 (c=10,id=30) 就停，锁范围变成 (5,10] 到 (c=10,id=30) 的前开后闭区间，比案例六小。

实践意义：**删除数据时尽量加 LIMIT**，既控制删除条数更安全，又减小加锁范围。

![案例七](/imgs/mysql/record-gap-next-key-locks/image-20220714135007118.png)

![案例七加锁范围](/imgs/mysql/record-gap-next-key-locks/image-20220714135025045-16577778257713.png)

### 案例八：一个死锁

```sql
-- Session A
SELECT * FROM t_case WHERE c=10 LOCK IN SHARE MODE;  -- (5,10] 临键锁 + (10,15) 间隙锁
-- Session B
UPDATE t_case SET d=0 WHERE c=10;  -- 也要加 (5,10]，进入等待
-- Session A
INSERT INTO t_case VALUES (8,8,8);  -- 被 Session B 的间隙锁挡住，形成死锁，InnoDB 让 B 回滚
```

![案例八](/imgs/mysql/record-gap-next-key-locks/image-20220714135047760.png)

### 案例九：ORDER BY 索引排序（主键）

```sql
SELECT * FROM t_case WHERE id>9 AND id<12 ORDER BY id DESC FOR UPDATE;
```

1. `ORDER BY id DESC` 要先找到"第一个 id<12 的值"，树搜索定位到 (10,15) 间隙，id=15 不满足条件退化为间隙锁 (10,15)；
2. 再向左遍历，此时不是等值查询，扫到 id=5，加 (0,5] 临键锁。

要点：通过树搜索定位记录时用"等值查询"的方法，向左遍历时用范围规则。

![案例九](/imgs/mysql/record-gap-next-key-locks/image-20220714135130668.png)

### 案例十：ORDER BY 索引排序（普通索引）

```sql
SELECT * FROM t_case WHERE c>=10 AND c<20 ORDER BY c DESC FOR UPDATE;
```

1. 先定位最右边的 c=20：加 (15,20] 临键锁，向右遍历 c=25 不满足退化为间隙锁 (20,25)；
2. 向左遍历到 c=10 停，加 (5,10] 临键锁——这正是阻塞后续插入的原因；
3. 因为 `SELECT *` 且 c=20/15/10 都存在，主键上还要加对应的行锁。

最终锁范围：索引 c 上 (5,25)，主键上 id=15、20 的行锁。

![案例十](/imgs/mysql/record-gap-next-key-locks/image-20220714135206504.png)

### 案例十一：UPDATE 先插入后删除

```sql
UPDATE t_case SET c=1 WHERE c=5;  -- 应谨慎
```

按 c>5 查到的第一个记录是 c=10，所以不加 (0,5]。Session A 的锁范围是索引 c 上的 (5,10]、(10,15]、(15,20]、(20,25]、(25,supremum]。

Session B 的 `UPDATE` 把 c=5 改成 c=1，可理解为"先插入 (c=1,id=5)、再删除 (c=5,id=5)"——插入会落进 A 的锁范围而受阻。这提醒我们：**更新索引列本质上是在索引里移动记录**，会触发插入和删除两套加锁。

![案例十一](/imgs/mysql/record-gap-next-key-locks/image-20220714135300189.png)

![案例十一加锁变化](/imgs/mysql/record-gap-next-key-locks/image-20220714135333089.png)

## 5.7 与 8.4 的观察方式差异

查看锁信息的入口在两个版本不同，写诊断脚本时要注意：

- **5.7 及之前**：查 `information_schema.INNODB_LOCKS`、`INNODB_LOCK_WAITS`、`INNODB_TRX`。但 `INNODB_LOCKS` **只能看到阻塞别人的锁**，看不到未阻塞事务持有的锁。
- **8.0 起**：旧表被移除，改用 `performance_schema.data_locks` 和 `data_lock_waits`。它们不仅能看到阻塞锁，还能看到事务**持有**的锁——上面那些 `X,REC_NOT_GAP`、`X,GAP` 就是从这里读出来的。

本机 5.7.44 实测：一个事务单独持有 id=8 的 X 锁时，`INNODB_LOCKS` 是空的；直到另一个事务也来 UPDATE 同一行进入等待，`INNODB_LOCKS` 才出现两行 X RECORD 锁，`INNODB_LOCK_WAITS` 显示 `requesting_trx_id` 与 `blocking_trx_id` 的对应关系。

## 本篇小结

- 记录锁 `REC_NOT_GAP` 只锁一行；间隙锁 `GAP` 锁开区间、只为防插入、彼此兼容；临键锁（普通 `X`）锁前开后闭区间，是 RR 的默认单位。
- 插入意向锁是特殊的间隙锁，不是表级意向锁；同一间隙不同位置插入互不等待。
- 锁加在索引上：唯一索引等值退化为行锁，非唯一索引要向右多扫一段；不走索引会锁全表。
- 加锁口诀：两原则（临键锁为基本单位、访问到的才加锁）、两优化（唯一等值退化行锁、等值右扫退化间隙锁）、一 bug（唯一索引范围多扫一个不满足值）。
- 删除加 LIMIT 能缩小加锁范围；更新索引列等于"先插后删"，会触发额外加锁。
- 8.4 用 `performance_schema.data_locks`，5.7 用 `information_schema.INNODB_LOCKS`（只能看阻塞锁）。

下一篇讲死锁：怎么产生、怎么从日志里读出来、InnoDB 怎么处理，以及悲观锁和乐观锁这两种应用层的并发控制思路。
