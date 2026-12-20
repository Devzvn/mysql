---
title: 锁（一）：并发问题、锁分类、表锁与行锁
section: 事务与锁
order: 33
description: 先分清共享锁、排他锁与意向锁，再进入 InnoDB 行锁。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）的 InnoDB，与 **5.7.44** 的差异单独标注。文中的锁信息查询在 3307（8.4）与 3308（5.7）两个实例上实测过。

从这一篇起用三篇讲锁：本篇建立分类框架并讲表级锁，第二篇深入 InnoDB 的三种行锁算法，第三篇讲死锁与悲观/乐观锁。

## 并发事务访问同一条记录

先看为什么需要锁。并发事务访问相同记录分三种情况。

### 读-读

多个事务相继读取相同记录。读操作本身不改数据，不会引发问题，允许并发发生。

### 写-写

多个事务相继修改同一条记录，会发生**脏写**：任何一个隔离级别都不允许它发生。解决办法是让这些事务**排队执行**，排队靠锁实现。

锁本质上是内存中的一个结构。事务执行前，记录并没有关联的锁结构。当事务 T1 要改动某条记录时，先检查内存里有没有与它关联的锁结构：

![记录与锁结构](/imgs/mysql/locks-overview/image-20220711181120639.png)

没有就创建一个，锁结构里有两个关键属性：`trx 信息`（哪个事务生成的）和 `is_waiting`（是否在等待）。T1 是第一个加锁的，`is_waiting=false`，加锁成功，继续执行：

![T1 加锁成功](/imgs/mysql/locks-overview/image-20220711192633239.png)

T1 提交前，T2 也想改这条记录：检查到已有锁结构，于是也生成一个，但 `is_waiting=true`，表示要等待，加锁失败：

![T2 加锁失败等待](/imgs/mysql/locks-overview/image-20220711193732567.png)

T1 提交后释放自己的锁结构，发现 T2 在等，就把 T2 锁结构的 `is_waiting` 改为 false，唤醒 T2 的线程——T2 至此获得锁：

![T1 提交唤醒 T2](/imgs/mysql/locks-overview/image-20220711194904328.png)

由此可以统一几种说法：

- **不加锁**：不需要在内存生成锁结构，直接执行。
- **加锁成功**：生成了锁结构且 `is_waiting=false`，事务可继续执行。
- **加锁失败/没获取到锁**：生成了锁结构但 `is_waiting=true`，事务需要等待。

### 读-写或写-读

一个事务读、另一个改，可能出现脏读、不可重复读、幻读。有两种解决方案：

**方案一：读用 MVCC，写加锁。** 普通 SELECT 生成 Read View 读历史版本；写操作永远针对最新版本加锁。读历史版本和改最新版本不冲突，所以读写不阻塞。这是 InnoDB 默认的做法。

**方案二：读、写都加锁。** 有些业务不允许读旧版本（比如读出余额、加上本次扣减、再写回），必须在读的时候加锁，让读写也像写写一样排队。缺点是并发度下降。

对比来看：MVCC 下读写不冲突，性能更高；加锁下读写要排队，影响性能。一般优先用 MVCC，只有业务确实要求读最新且不允许别人改时，才手动加锁。

## 锁分类

MySQL 里的锁可以按三个维度分类。

![锁的分类](/imgs/mysql/locks-overview/image-20241203235138189.png)

**按粒度**：表级锁、行级锁、页级锁。

| 锁 | 粒度 | 冲突概率 | 并发度 | 死锁 | 主要引擎 |
|---|---|---|---|---|---|
| 表锁 | 整张表 | 最高 | 最低 | 不会 | MyISAM、InnoDB、BDB |
| 行锁 | 一行 | 最低 | 最高 | 会 | InnoDB |
| 页锁 | 相邻一组记录 | 介于两者之间 | 一般 | 会 | BDB |

**按类型**：读锁（S 锁，共享）和写锁（X 锁，排他），以及表级的意向锁 IS/IX。

- **S 锁**：同一份数据多个读可以同时进行，互不阻塞。事务 A 加了 S 锁后可读不可改，其他事务能再加 S 锁，但不能加 X 锁。
- **X 锁**：当前写操作没完成前，阻断其他写锁和读锁。事务 A 加了 X 锁后可读可改，其他事务既不能读也不能改。
- **IS/IX 锁**：表级意向锁。给行加 S/X 锁之前，先给表加 IS/IX 锁，后面详述。

**按态度**：乐观锁与悲观锁。这是应用层的并发控制思想，不是 MySQL 的具体锁类型，见"锁（三）"。

这里要纠正一个常见误解：有人认为"RC 读加 S 锁、RR 读加 S 锁到事务结束"。实际上 InnoDB 的**普通 SELECT 是快照读，根本不加锁**；只有 `FOR UPDATE`、`LOCK IN SHARE MODE` 这类当前读才加锁。加了锁的读，其锁的持有期才和隔离级别、事务边界有关。

## 读锁、写锁

- **读锁**（S，共享锁）：多个事务对同一份数据的读操作可以同时进行，互不阻塞。
- **写锁**（X，排他锁）：当前写操作完成前，阻断其他写锁和读锁，保证同一时刻只有一个事务写入。

对 InnoDB 来说，读锁和写锁既能加在表上，也能加在行上。表级 S/X 锁用得少，行级 S/X 锁才是核心。

## 表锁

表锁锁定整张表，是最基本的锁策略，与存储引擎无关，开销最小。一次锁住整表能很好地避免死锁，代价是锁争用概率高、并发度低。

### 表级别的 S 锁、X 锁

对表执行 `SELECT`/`INSERT`/`DELETE`/`UPDATE`，InnoDB **不会**加表级 S/X 锁；执行 `ALTER TABLE`、`DROP TABLE` 这类 DDL 时的阻塞，是通过 server 层的**元数据锁（MDL）**实现的，不是表级 S/X 锁。

InnoDB 自己的表级 S/X 锁只在特殊情况（如崩溃恢复、`autocommit=0` 且 `innodb_table_locks=1`）才会用到：

```sql
LOCK TABLES t READ;   -- InnoDB 对表 t 加表级 S 锁
LOCK TABLES t WRITE;  -- InnoDB 对表 t 加表级 X 锁
```

实际使用 InnoDB 时应避免手动 `LOCK TABLES`——它不提供额外保护，只会降低并发能力。InnoDB 的真正优势是细粒度行锁。

作为对照，看 MyISAM 的表锁行为。先建表：

```sql
CREATE TABLE mylock (
  id INT NOT NULL PRIMARY KEY AUTO_INCREMENT,
  name VARCHAR(20)
) ENGINE=MYISAM;
INSERT INTO mylock(name) VALUES ('a');
SHOW OPEN TABLES;                -- 关注 In_use 字段
LOCK TABLES mylock READ;         -- 表级共享读锁
LOCK TABLES mylock WRITE;        -- 表级排他写锁
UNLOCK TABLES;                   -- 释放
```

![创建 MyISAM 表](/imgs/mysql/locks-overview/image-20241210221830154.png)

![查看表锁状态](/imgs/mysql/locks-overview/image-20241210221900247.png)

![加表锁](/imgs/mysql/locks-overview/image-20241210222007088.png)

![释放表锁](/imgs/mysql/locks-overview/image-20241210222018748.png)

加读锁后，本会话只能读该表、不能写，也不能操作其他表；其他会话可读、写会被阻塞：

![读锁阻塞写](/imgs/mysql/locks-overview/image-20220711220553225.png)

![读锁下的并发表现](/imgs/mysql/locks-overview/image-20220711220616537.png)

加写锁后，本会话可读写该表，其他会话读写都被阻塞：

![写锁阻塞其他会话](/imgs/mysql/locks-overview/image-20220711220711630.png)

![写锁下的并发表现](/imgs/mysql/locks-overview/image-20220711220730112.png)

表锁的兼容性总结：

| 锁类型 | 自己可读 | 自己可写 | 自己可操作其他表 | 他人可读 | 他人可写 |
|---|---|---|---|---|---|
| 读锁 | 是 | 否 | 否 | 是 | 否（等待） |
| 写锁 | 是 | 是 | 否 | 否（等待） | 否（等待） |

### 意向锁

意向锁是 InnoDB 的一种**表级锁**，用来协调行锁和表锁共存。它有两个特点：

1. 表明"某个事务正在某些行持有锁，或准备持有锁"；
2. **意向锁不与行级锁冲突**——这是关键。

意向锁分两种：

- **IS（意向共享锁）**：事务打算对表中某些行加 S 锁。加行级 S 锁前，先获得表的 IS 锁。
- **IX（意向排他锁）**：事务打算对表中某些行加 X 锁。加行级 X 锁前，先获得表的 IX 锁。

意向锁由存储引擎自动维护，用户无法手动操作。

**它解决什么问题？** 事务 T1 给某行加了 X 锁后，表上会有一个 IX 锁。如果 T2 想给整张表加 X 锁，它不需要逐行检查有没有行锁，只要看表上有没有 IX 锁——有就被阻塞。没有意向锁的话，T2 得遍历每一页每一行去检查，代价极高。

本机 8.4.13 实测：会话执行 `SELECT * FROM t_student WHERE id=8 FOR UPDATE` 时，查询 `performance_schema.data_locks` 能看到两行锁：

<div class="run-result">
<p>运行结果</p>
<pre><code>ENGINE   OBJECT_NAME  LOCK_TYPE  LOCK_MODE       LOCK_STATUS  LOCK_DATA
INNODB   t_student    TABLE      IX              GRANTED      NULL
INNODB   t_student    RECORD     X,REC_NOT_GAP   GRANTED      8</code></pre>
</div>

表级 IX + 行级 X（记录锁）同时存在，正是意向锁协调多粒度锁的直接证据。

意向锁案例的演示表与截图：

![意向锁案例数据](/imgs/mysql/locks-overview/image-20241210222441380.png)

![意向锁等待一](/imgs/mysql/locks-overview/image-20241210223038683.png)

![意向锁等待二](/imgs/mysql/locks-overview/image-20241210223054402.png)

![意向锁兼容性一](/imgs/mysql/locks-overview/image-20241210223457442.png)

![意向锁兼容性二](/imgs/mysql/locks-overview/image-20241210223508114.png)

![意向锁兼容性三](/imgs/mysql/locks-overview/image-20241210223553818.png)

### 自增锁（AUTO-INC 锁）

向含有 `AUTO_INCREMENT` 列的表插入数据时，需要获取一种特殊的表级锁——AUTO-INC 锁。语句执行时在表级加 AUTO-INC 锁，为每条待插入记录分配递增值，语句结束后释放。一个事务持有它期间，其他事务的插入会被阻塞，从而保证一条语句内分配的值连续。

插入语句按行数是否可预知分三类：

- **Simple inserts**：能预先确定插入行数，如单行/多行 `INSERT ... VALUES()`、`REPLACE`。
- **Bulk inserts**：事先不知道行数，如 `INSERT ... SELECT`、`REPLACE ... SELECT`、`LOAD DATA`。
- **Mixed-mode inserts**：行数已知但部分行指定了自增值，如 `INSERT INTO t VALUES (1,'a'),(NULL,'b')`，以及 `INSERT ... ON DUPLICATE KEY UPDATE`。

`innodb_autoinc_lock_mode` 控制锁的模式，三个取值：

- **0（传统模式）**：所有 INSERT 都加表级 AUTO-INC 锁并保持到语句结束。保证 binlog 重放时主从自增值一致，但并发受限。
- **1（连续模式）**：Bulk inserts 用表级锁；Simple inserts 用轻量 mutex 一次性取够所需值，不锁表（除非别人持有 AUTO-INC 锁）。
- **2（交错模式）**：所有类型的自增值保证唯一且单调递增，但多条语句交叉执行时，同一语句内分配的值可能不连续。

**版本差异**：从 MySQL 8.0 起，默认值是 **2**（交错模式）；本机实测 8.4.13 为 2，**5.7.44 为 1**（连续模式）。这是 5.7 迁移到 8.x 时需要注意的行为变化——如果依赖"单条语句内自增值连续"，升级后要显式设为 1。

```sql
SHOW VARIABLES LIKE 'innodb_autoinc_lock_mode';
```

MySQL 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>+--------------------------+-------+
| Variable_name            | Value |
+--------------------------+-------+
| innodb_autoinc_lock_mode | 2     |
+--------------------------+-------+</code></pre>
</div>

![自增列与插入结果](/imgs/mysql/locks-overview/image-20241210223648871.png)

![自增锁模式演示](/imgs/mysql/locks-overview/image-20241210223729739.png)

### 元数据锁（MDL 锁）

MDL（Metadata Locks）从 MySQL 5.5 引入，属于表锁范畴，作用是保证读写的正确性：如果一个查询正在遍历表数据，另一个线程同时改了表结构，查询结果就会和结构对不上。

规则很简单：

- 对表做增删改查，加 **MDL 读锁**；
- 对表做结构变更（DDL），加 **MDL 写锁**。

读锁之间不互斥，多个线程可同时增删查改；读写锁之间、写锁之间互斥，保证 DDL 安全。MDL 不需要显式使用，访问表时自动加上。

演示：会话 A 开启事务并 `SELECT COUNT(1) FROM teacher`（拿到 MDL 读锁），会话 B 执行 `ALTER TABLE teacher ADD age INT`（申请 MDL 写锁）会被阻塞，会话 C 用 `SHOW PROCESSLIST` 能看到 B 处于等待状态。

![会话A查询](/imgs/mysql/locks-overview/image-20241210224431255.png)

![会话B改表结构被阻塞](/imgs/mysql/locks-overview/image-20241210224405164.png)

![show processlist 查看阻塞](/imgs/mysql/locks-overview/image-20241210224353951.png)

MDL 有个著名的"踩踏"问题：会话 A 持有读锁，会话 B 的 DDL 等待写锁，此时会话 C 及后续所有查询也会被 B 阻塞——因为写锁请求排在前面，后来的读锁要等它。结果是整张表完全不可读写。线上加字段前要先确认没有长事务占着 MDL 读锁，必要时用 `LOCK WAIT` 或在线 DDL 工具控制。

### 全局锁

全局锁对整个数据库实例加锁，让全库处于只读状态：

```sql
FLUSH TABLES WITH READ LOCK;  -- 加全局读锁
UNLOCK TABLES;                -- 解锁
```

加锁后，其他线程的数据更新、DDL、更新类事务提交都会被阻塞。典型用途是做**全库逻辑备份**，保证备份期间数据一致。

## 行锁

行锁只锁一行，在存储引擎层实现——server 层没有行锁机制。优点是粒度小、冲突少、并发高；缺点是开销大、加锁慢、可能死锁。

InnoDB 与 MyISAM 最大的两点不同就是：支持事务、采用行级锁。

在 InnoDB 中：

- `UPDATE`、`DELETE`、`INSERT` 会自动给涉及的数据加 **X 锁**；
- 普通 `SELECT` 不加锁（快照读）；
- 可以显式加锁：

```sql
SELECT * FROM t WHERE ... LOCK IN SHARE MODE;  -- S 锁
SELECT * FROM t WHERE ... FOR UPDATE;          -- X 锁
```

InnoDB 的行锁是通过给**索引数据页上的记录**加锁实现的，有三种算法：

- **Record Lock（记录锁）**：锁住单条记录，RC、RR 都支持；
- **Gap Lock（间隙锁）**：锁住索引记录之间的间隙，只在 RR 下生效；
- **Next-Key Lock（临键锁）**：记录锁 + 间隙锁，锁住记录及其前面的间隙，RR 下 InnoDB 的默认加锁方式。

"锁加在索引上"这一点非常重要：**如果查询不走索引，InnoDB 会锁住表中所有记录**（相当于表锁）。这是"锁（二）"要详细展开的内容。

### 准备实验数据

后面两篇都基于这张稀疏主键的表：

```sql
CREATE TABLE t_student (
  id INT PRIMARY KEY,
  name VARCHAR(20) NOT NULL,
  class VARCHAR(10) NOT NULL
) ENGINE=InnoDB;
INSERT INTO t_student VALUES
(1,'张三','一班'),(3,'李四','一班'),(8,'王五','二班'),(15,'赵六','二班'),(20,'钱七','三班');
```

![实验表数据](/imgs/mysql/locks-overview/image-20241210224702215.png)

主键索引简化后，只把记录按顺序列出来：

![主键索引记录示意](/imgs/mysql/locks-overview/image-20220713163353648.png)

页锁在实际 InnoDB 用不到，这里只作概念对照：它锁定相邻一组记录，粒度、开销、并发度介于行锁与表锁之间，也会死锁，主要见于 BDB 引擎。

## 本篇小结

- 写-写靠锁排队，读-写靠 MVCC 或加锁；普通 SELECT 是快照读，不加锁。
- 锁按粒度分表/行/页锁，按类型分 S/X 锁，按思想分乐观/悲观锁。
- 意向锁（IS/IX）是表级锁，用来快速判断表里有没有行锁，不与行锁冲突；实测 `data_locks` 能看到表 IX + 行 X 并存。
- 自增锁模式 8.4 默认 2、5.7 默认 1，这是升级时要注意的差异。
- MDL 自动加在表上，DML 加读锁、DDL 加写锁，写锁请求会阻塞后续所有读写。
- InnoDB 行锁加在索引记录上，分记录锁、间隙锁、临键锁三种算法；不走索引会锁全表。

下一篇用本机 `data_locks` 的实测输出，把记录锁、间隙锁、临键锁各自的加锁范围讲清楚，并给出可套用的加锁规则。
