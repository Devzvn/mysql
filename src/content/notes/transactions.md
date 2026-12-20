---
title: 事务：ACID、隔离级别与提交语义
section: 事务与锁
order: 31
description: 从 ACID 到隔离级别，建立事务与一致性问题的坐标系。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）的 InnoDB，与 **5.7.44** 的差异单独标注。文中所有命令和输出都在本机两个实例上实测过：8.4 用 3307 端口，5.7 用 3308 端口。

事务是理解锁、MVCC 和崩溃恢复的入口。这一篇先把"事务是什么、要保证什么、并发会带来哪些问题"讲清楚，后面四篇再依次展开 MVCC 和三种锁。

## 事务的概念

事务是一个操作序列，里面的一组数据库命令被当作一个整体提交或撤销：要么全部执行，要么全部不执行，是一个不可分割的工作单元。它也是并发场景下数据库调度的最小控制单元。

最经典的例子是转账。A 给 B 转 100 元，至少要执行两条语句：

```sql
UPDATE account SET money = money - 100 WHERE name = 'A';
UPDATE account SET money = money + 100 WHERE name = 'B';
```

如果只执行了第一条就断电，A 的钱少了、B 的钱没多，这就是事务要避免的情况。事务处理的原则是：所有操作作为一个工作单元执行，要么全部 `commit` 永久保存，要么全部 `rollback` 回到最初状态。

MySQL 里是否支持事务取决于存储引擎。用 `SHOW ENGINES` 可以看到各引擎对事务、XA 和保存点的支持情况。本机 5.7.44 的输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>Engine          Support  Transactions  XA    Savepoints
InnoDB          DEFAULT  YES           YES   YES
MRG_MYISAM      YES      NO            NO    NO
MEMORY          YES      NO            NO    NO
BLACKHOLE       YES      NO            NO    NO
MyISAM          YES      NO            NO    NO
CSV             YES      NO            NO    NO
ARCHIVE         YES      NO            NO    NO</code></pre>
</div>

8.4.13 的输出一致：只有 InnoDB 完整支持事务、XA 和保存点。这也是后面所有讨论都默认使用 InnoDB 的原因。

![各存储引擎对事务的支持](/imgs/mysql/transactions/image-20241201221709923.png)

## 事务的 ACID 特性

一个逻辑工作单元要成为事务，必须满足四个特性：原子性（Atomicity）、一致性（Consistency）、隔离性（Isolation）和持久性（Durability）。

### 原子性

原子性指事务是一个原子操作单元，对数据的修改要么全做、要么全不做。事务中任何一步失败，整个事务都失败。

原子性的实现要联系到 Buffer Pool 和日志。数据页先在内存里修改，之后再刷盘，中间存在两种需要兜底的情况：

- 事务已提交，但 Buffer Pool 的脏页还没刷盘——靠 **Redo Log** 恢复，保证修改不丢；
- 事务没提交，但脏页已经刷盘——靠 **Undo Log** 撤销，保证不该存在的数据不出现。

每个写事务都会修改 Buffer Pool 并产生对应的 Redo/Undo 日志，这些日志先于脏页落盘。崩溃后重启，Redo 重做已提交的修改，Undo 回滚未提交的修改。这两类日志分别在"Redo Log"和"Undo Log"两章详述。

### 持久性

持久性指事务一旦提交，它对数据库的改变就是永久的，后续操作和故障都不应影响结果。

从应用角度看，一个"提交"动作背后包含 binlog 落地、binlog 发送给从库、存储引擎提交、`flush_logs`、checkpoint、写事务提交标记等一系列动作，都是保证数据完整性与持久性的手段。

![提交动作背后的持久化步骤](/imgs/mysql/transactions/image-20230304133911387.png)

MySQL 的持久性也依赖 WAL（Write-Ahead Logging，先写日志再写磁盘）：redo log 在系统崩溃重启时修复数据。可以说，原子性保证的是逻辑上的持久性，存储引擎的刷盘保证的是物理上的持久性。

### 隔离性

隔离性指一个事务的执行不能被其他事务干扰，事务内部的操作及使用的数据对并发事务是隔离的。

SQL 标准定义了四种隔离级别，从低到高是读未提交、读已提交、可重复读、可串行化。隔离性主要靠**锁**和**多版本并发控制（MVCC）**两种技术实现——这正是接下来四篇的主题。

### 一致性

一致性指事务开始前后，数据库的完整性约束没有被破坏。事务完成时数据必须处于一致状态；事务进行中数据可能暂时不一致；事务成功完成后必须回到已知的一致状态。

转账例子里，不管事务成功还是失败，A 和 B 的存款总额在事务结束后应与事务前一致。

一致性包含两层含义：

- **约束一致性**：表结构里定义的外键、CHECK、唯一索引等约束。这里要纠正一个常见的旧说法——"MySQL 不支持 CHECK"。从 **MySQL 8.0.16** 起 InnoDB 已经支持 CHECK 约束，8.4 支持它；5.7 会解析但忽略 CHECK 定义，这是两个版本的实际差异。
- **数据一致性**：一个综合性结果，由原子性、持久性、隔离性共同保证，而不是依赖某一项技术。

![一致性的两个层面](/imgs/mysql/transactions/image-20230304134052079.png)

四个特性之间的关系是：原子性是基础，隔离性是手段，一致性是约束条件，持久性是目的。其中三个特性都与 WAL 相关，依赖 Redo/Undo 日志实现。

![ACID 四特性的关系](/imgs/mysql/transactions/image-20230304134116215.png)

### 总结

ACID 不是四项并列的技术，而是一个目标体系：用原子性和隔离性控制并发与故障，用持久性保证结果不丢，最终达到一致性。后面讨论 Redo、Undo、锁和 MVCC 时，可以随时回来看这张关系图，知道每种机制在支撑哪一项。

## 事务的状态

事务对应一个或多个数据库操作，按其执行阶段可划分为几种状态：

- **活动的（active）**：事务对应的操作正在执行。
- **部分提交的（partially committed）**：最后一个操作执行完成，但改动还在内存里，没有刷新到磁盘。
- **失败的（failed）**：事务在活动或部分提交状态遇到错误（数据库错误、操作系统错误、断电，或人为停止），无法继续执行。
- **中止的（aborted）**：失败事务的改动被回滚，数据库恢复到执行前的状态。回滚完成后事务进入中止状态。
- **提交的（committed）**：部分提交的事务把改动同步到磁盘后，进入提交状态。

![事务状态转换图](/imgs/mysql/transactions/image-20220328105721251.png)

只有进入"提交"或"中止"状态，事务生命周期才算结束。提交的修改永久生效，中止的修改全部回滚。

## 事务控制的演进

在引入成熟的锁和 MVCC 之前，可以想象并发控制经历了几个逐步优化的思路。理解这条演进线，能看清锁为什么要设计成现在这样。

### 排队

最简单的方法是全局排队：某个时刻只处理一个事务，所有事务串行执行。一致性最强，但性能最低。

![全局排队](/imgs/mysql/transactions/image-20230304134240498.png)

### 排他锁

引入锁之后可以支持并发。当事务之间涉及相同数据项时，用排他锁（互斥锁）让先进入的事务独占数据项，其他事务阻塞等待。注意在整个事务结束前锁都不会释放，所以后面的事务必须等前一个完全结束。

![排他锁](/imgs/mysql/transactions/image-20230304134259127.png)

### 读写锁

排他锁过于保守——两个只读事务其实互不干扰。于是把锁按操作类型细化：读读之间不加锁可以并行，读写、写读、写写之间仍用排他锁。

![读写锁](/imgs/mysql/transactions/image-20230304134325843.png)

MVCC 是在这条线上又前进了一步：它让读操作不去加锁，而是读历史版本，从而实现读写并行。这就是下一篇的内容。

## 事务隔离级别

### 数据并发问题

并发事务处理可能带来四类问题。

#### 更新丢失

两个或多个事务更新同一行时，一个事务的修改覆盖了另一个事务已提交的修改。可分为回滚覆盖和提交覆盖：前者是一个事务回滚时把别的事务已提交的数据覆盖掉，后者是一个事务提交时覆盖别人的结果。

![更新丢失](/imgs/mysql/transactions/2023081509290612-1719042677120-42.png)

注意：在 8.4 和 5.7 的默认 RR 隔离级别下，普通的并发"读-改-写"并不会互相覆盖——因为写操作会加锁排队，后写的事务基于最新值更新。更新丢失多发生在"先读出旧值、算好新值、再整体写回"的应用逻辑里（比如 Java 对象里改完再 `UPDATE ... SET money=新值`），这要靠乐观锁或悲观锁在应用层解决，而不是隔离级别。

#### 脏读

一个事务读到了另一个事务**修改但未提交**的数据。如果那个事务随后回滚，读到的就是不存在的数据。

![脏读](/imgs/mysql/transactions/202308150929059-1719042600079-33.png)

#### 不可重复读

同一个事务内多次读取同一行，结果不一致。两次读取之间，另一个事务修改并提交了该行。

![不可重复读](/imgs/mysql/transactions/2023081509290610-1719042640012-35.png)

#### 幻读

同一个事务按相同条件多次查询，结果集的行数不一致——后面的查询多出或少了几行。典型场景是：事务 A 按某条件读取一批行，事务 B 在同一范围插入了新行并提交，A 再读时就看到了"幻影行"。

![幻读](/imgs/mysql/transactions/2023081509290611-1719042657327-38.png)

幻读和不可重复读容易混淆：前者针对**结果集的行数变化**（插入/删除），后者针对**同一行的内容变化**（修改）。

### 隔离级别类型

SQL 标准定义了四种隔离级别，用它们来权衡上面这些问题：

| 事务隔离级别 | 脏读 | 不可重复读 | 幻读 |
| :---: | :---: | :---: | :---: |
| 读未提交（READ UNCOMMITTED） | 可能 | 可能 | 可能 |
| 读已提交（READ COMMITTED） | 不可能 | 可能 | 可能 |
| 可重复读（REPEATABLE READ） | 不可能 | 不可能 | 可能 |
| 可串行化（SERIALIZABLE） | 不可能 | 不可能 | 不可能 |

- **读未提交**：能看到其他未提交事务的结果，隔离级别最低，并发能力最好但问题最多。
- **读已提交**：只能看到已提交事务的改动，解决脏读，但可能出现不可重复读。这是 Oracle、SQL Server 等数据库的默认级别。
- **可重复读**：保证同一事务多次读取同一行看到相同结果，解决不可重复读。**MySQL InnoDB 的默认级别**，并且它比标准定义更强——配合 MVCC 和临键锁，在 InnoDB 下也解决了幻读（详见 MVCC 篇和"锁（二）"）。
- **可串行化**：所有操作串行执行，解决所有并发问题，但会带来大量超时和锁竞争，性能最低。

隔离级别越高，并发问题越少，但并发能力越差。选择时要看业务对这些问题的敏感度。

**隔离级别与锁的关系**：

- 隔离级别是 SQL 标准定义的一套"并发控制整体方案"，本质上封装了锁和 MVCC 的使用细节。
- 锁是并发控制的基础机制，隔离性最终靠锁和 MVCC 实现。
- 对使用者来说，优先用隔离级别；只有当默认级别解决不了具体问题时，才需要在代码里手动加锁（悲观锁/乐观锁）。

![四种隔离级别与并发性能的关系](/imgs/mysql/transactions/image-20241201223831568.png)

### MySQL 隔离级别控制

MySQL 默认是 REPEATABLE READ。查看当前隔离级别时，**8.4 与 5.7 的变量名不同**，这是最容易踩坑的版本差异。

8.4.13 上，旧变量 `tx_isolation` 已经移除，只能用 `transaction_isolation`。本机实测：

```sql
SHOW VARIABLES LIKE 'transaction_isolation';
```

<div class="run-result">
<p>运行结果</p>
<pre><code>+-----------------------+-----------------+
| Variable_name         | Value           |
+-----------------------+-----------------+
| transaction_isolation | REPEATABLE-READ |
+-----------------------+-----------------+</code></pre>
</div>

5.7.44 上两个名字都在（`transaction_isolation` 从 5.7.20 起引入，用来替换 `tx_isolation`），本机实测两者都返回 REPEATABLE-READ：

```sql
SHOW VARIABLES LIKE 'tx_isolation';
```

<div class="run-result">
<p>运行结果</p>
<pre><code>+---------------+-----------------+
| Variable_name | Value           |
+---------------+-----------------+
| tx_isolation  | REPEATABLE-READ |
+---------------+-----------------+</code></pre>
</div>

所以跨版本脚本要写 `@@transaction_isolation`——它在 5.7.20+ 和 8.4 上都可用，而 `@@tx_isolation` 在 8.4 上会报未知变量。

![查看隔离级别](/imgs/mysql/transactions/image-20241201224331327.png)

设置隔离级别：

```sql
SET transaction_isolation = 'READ-UNCOMMITTED';
SET transaction_isolation = 'READ-COMMITTED';
SET transaction_isolation = 'REPEATABLE-READ';
SET transaction_isolation = 'SERIALIZABLE';
```

### 事务隔离级别的作用范围

隔离级别有全局和会话两个作用范围。

**全局级**：对所有会话有效，但对当前已经存在的会话无效，只对执行完该语句之后新建的会话起作用。

```sql
SHOW GLOBAL VARIABLES LIKE '%isolation%';
SELECT @@global.transaction_isolation;
SET GLOBAL transaction isolation level read committed;
```

![查看全局隔离级别](/imgs/mysql/transactions/image-20241201224511813.png)

![设置全局隔离级别](/imgs/mysql/transactions/image-20241201224537431.png)

**会话级**：只对当前会话有效；对当前会话后续所有事务有效；如果在事务之间执行，则对后续事务有效；可以在已开启的事务中间执行，但不影响当前正在执行的事务。

```sql
SHOW SESSION VARIABLES LIKE '%isolation%';
SELECT @@session.transaction_isolation;
SELECT @@transaction_isolation;           -- 不带前缀时默认是 session 级
SET SESSION transaction isolation level read committed;
```

![查看会话隔离级别](/imgs/mysql/transactions/image-20241201224624885.png)

![设置会话隔离级别](/imgs/mysql/transactions/image-20241201224704902.png)

## MySQL 事务控制语句

常用的事务控制语句：

- `BEGIN` 或 `START TRANSACTION`：显式开启一个事务。
- `COMMIT` / `COMMIT WORK`：提交事务，改动变为永久。
- `ROLLBACK` / `ROLLBACK WORK`：回滚事务，撤销所有未提交改动。
- `SAVEPOINT S1`：在事务中创建回滚点，一个事务可以有多个。
- `ROLLBACK TO [SAVEPOINT] S1`：回滚到指定标记点，不结束事务。

`START TRANSACTION` 相比 `BEGIN` 可以跟几个修饰符：

- `READ ONLY`：只读事务，只能读不能改。
- `READ WRITE`：读写事务（默认）。
- `WITH CONSISTENT SNAPSHOT`：启动一致性读，只在 REPEATABLE READ 下有效，作用是让事务一开始就建立 Read View，而不是等第一次快照读。

### 一次完整的事务演示

先准备账户表：

```sql
CREATE TABLE t_account (
  id INT PRIMARY KEY,
  name VARCHAR(20) NOT NULL,
  money DECIMAL(10,2) NOT NULL
) ENGINE=InnoDB;
INSERT INTO t_account VALUES (1,'zhangsan',1000),(2,'lisi',1000);
```

![准备账户表](/imgs/mysql/transactions/image-20241201224854501.png)

下面在本机 8.4.13（3307）上演示。会话 1 开启事务，改 zhangsan 的余额加 100：

```sql
BEGIN;
UPDATE t_account SET money = money + 100 WHERE id = 1;
SELECT * FROM t_account WHERE id = 1;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>id  name      money
1   zhangsan  1100.00</code></pre>
</div>

![会话1第一次修改](/imgs/mysql/transactions/image-20241201225029223.png)

此时会话 2 直接查询，看到的仍是 1000——因为会话 1 还没提交：

![会话2看不到未提交改动](/imgs/mysql/transactions/image-20241201225046242.png)

会话 1 接着设置保存点、修改 lisi、再插入一行，然后回滚到 S2。本机实测的完整过程：

```sql
SAVEPOINT s1;
UPDATE t_account SET money = money - 100 WHERE id = 2;
SAVEPOINT s2;
INSERT INTO t_account VALUES (3,'wangwu',1000);
ROLLBACK TO s2;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>id  name      money
1   zhangsan  1100.00
2   lisi      900.00

--- 回滚到 S2 后（撤销插入，保留两次 UPDATE） ---
id  name      money
1   zhangsan  1100.00
2   lisi      900.00</code></pre>
</div>

本机另一次实测（回滚到 S1）展示了更细的粒度：

<div class="run-result">
<p>运行结果</p>
<pre><code>--- after rollback to s1 ---
id  name      money
1   zhangsan  1100.00
2   lisi      1000.00     &lt;- lisi 的 -100 被撤销，zhangsan 的 +100 保留

--- after commit ---
id  name      money
1   zhangsan  1100.00
2   lisi      1000.00</code></pre>
</div>

要点：`ROLLBACK TO s1` 只撤销 s1 之后的改动，s1 之前的操作仍保留，事务也没有结束。只有 `COMMIT` 或完整的 `ROLLBACK` 才结束事务。

![保存点与回滚](/imgs/mysql/transactions/image-20241201225203226.png)

![回滚到保存点](/imgs/mysql/transactions/image-20241201225304559.png)

![提交事务](/imgs/mysql/transactions/image-20241201225400819.png)

提交后，会话 2 才能看到新值：

![提交后会话2看到新值](/imgs/mysql/transactions/image-20241201225418470.png)

## 事务自动提交

MySQL 默认开启自动提交：每个 SQL 语句被当成一个事务，执行完自动 `COMMIT`。本机两个实例实测 `@@autocommit` 都是 1。

```sql
SHOW VARIABLES LIKE 'autocommit';
SET autocommit = 0;   -- 关闭，当前会话后续操作都算在同一个事务里
SET autocommit = 1;   -- 开启（默认）
```

关闭自动提交后，当前会话的所有操作都属于同一个事务，直到输入 `rollback` 或 `commit` 才结束。注意：无论 autocommit 取值如何，`BEGIN`、`COMMIT`、`ROLLBACK` 都是独立的事务边界语句。

### 隐式提交的情况

有些语句会**隐式提交**当前事务，即使没有显式写 `COMMIT`。写事务代码时最容易在这里出错：

- **DDL**：`CREATE TABLE`、`ALTER TABLE`、`DROP TABLE` 等。
- **隐式使用或修改 mysql 库中的表**：如 `CREATE USER`、`GRANT`、`SET PASSWORD`。
- **事务控制或锁定语句**：
  - 事务未提交时又执行 `START TRANSACTION` 或 `BEGIN`，会先隐式提交上一个事务；
  - autocommit 为 OFF 时手动把它调成 ON，会隐式提交当前事务；
  - `LOCK TABLES`、`UNLOCK TABLES` 会隐式提交当前事务。
- **加载数据的语句**：如 `LOAD DATA`。
- **部分复制相关语句**：如 `CHANGE MASTER TO`。
- **其他语句**：如 `TRUNCATE TABLE`、`ANALYZE TABLE`、`OPTIMIZE TABLE`、`FLUSH TABLES WITH READ LOCK`。

一个典型陷阱：事务里先 `UPDATE`，再执行 `ALTER TABLE`，此时 UPDATE 已经被隐式提交，后面的 `ROLLBACK` 无法撤销它。写脚本时要把 DDL 移到事务之外。

## 本篇小结

- 事务的四个特性中，原子性靠 Undo/Redo，持久性靠 Redo 与 WAL，隔离性靠锁和 MVCC，一致性是三者共同作用的结果。
- 四类并发问题里，脏读对应"未提交"，不可重复读对应"同一行被改"，幻读对应"结果集行数变化"，更新丢失要靠应用层锁解决。
- 隔离级别越高越安全、并发越低。MySQL 默认 REPEATABLE READ，且比标准定义更强。
- 8.4 已移除 `tx_isolation`，跨版本脚本统一用 `@@transaction_isolation`；8.4 从 8.0.16 起支持 CHECK 约束，5.7 不支持。
- DDL 等操作会隐式提交，事务代码要避开。

下一篇讲 MVCC：用本机实测对比 RR 与 RC 下快照读的差别，并讲清版本链和 Read View 是怎么决定"哪些数据你能看见"的。
