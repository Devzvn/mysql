---
title: MVCC：版本链、ReadView 与当前读
section: 事务与锁
order: 32
description: 沿着版本链与 ReadView 解释一致性读怎样看到该看的行。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）的 InnoDB，与 **5.7.44** 的差异单独标注。文中的可见性对比实验都在本机 3307（8.4）与 3308（5.7）两个实例上跑过。

上一篇说隔离性靠锁和 MVCC 实现。这一篇讲 MVCC——它让"读"不必加锁就能看到一致的快照，是 InnoDB 高并发的基石。

## MVCC 概念

MVCC（Multi Version Concurrency Control，多版本并发控制）指对同一份数据保存多个版本，并通过事务的可见性规则，让每个事务看到自己应该看到的那一个版本。

它的核心思想是：写操作产生新版本，读操作读旧版本，读写互不阻塞。具体到 InnoDB：

- 每次事务修改一行前，先把修改前的数据和事务号记到 Undo Log 里，形成历史版本；
- 这些历史版本用回滚指针串成一条**版本链**；
- 事务做快照读时，用 **Read View** 判断版本链里哪个版本对自己可见。

MVCC 最大的好处是**读不加锁、读写不冲突**。在读多写少的系统里，这一点能极大提升并发性能。要注意 MVCC 只在 **READ COMMITTED** 和 **REPEATABLE READ** 两个隔离级别下工作：READ UNCOMMITTED 直接读最新版本，SERIALIZABLE 给所有读加锁，都用不上 MVCC。

![MVCC 让读写并行](/imgs/mysql/mvcc/image-20230304134348833.png)

## MVCC 优点

MVCC 是一种无锁的、解决读写冲突的并发控制方式：给事务分配单向增长的事务 ID，每次修改保存一个版本，版本与事务 ID 关联；读操作只读该事务开始前的快照。

它解决了这些问题：

- 读操作不阻塞写操作，写操作也不阻塞读操作，提升并发读写性能；
- 配合隔离级别解决脏读、不可重复读和大部分幻读问题。

但它**解决不了更新丢失**——两个事务都基于旧值算新值时，MVCC 各自读到一致的历史版本，最后写回仍会互相覆盖。这要靠悲观锁或乐观锁处理，见"锁（三）"。

## 当前读和快照读

这是理解 MVCC 最关键的一组概念。InnoDB 里的读分成两类：

- **快照读**（一致性读）：不加锁的普通 `SELECT`，读的是历史的、可能不是最新的版本。它基于 MVCC 实现。
- **当前读**：读的是记录的**最新版本**，而且会加锁，属于悲观锁。它是"加锁读"。

```sql
-- 快照读：普通 SELECT
SELECT * FROM player WHERE id = 1;

-- 当前读：加锁读
SELECT * FROM player WHERE id = 1 FOR UPDATE;          -- X 锁
SELECT * FROM player WHERE id = 1 LOCK IN SHARE MODE;  -- S 锁
```

此外，`INSERT`、`UPDATE`、`DELETE` 这些写操作走的也是当前读——它们必须先读到最新值，再修改。

### 快照读

不加锁的简单 `SELECT` 都属于快照读，是非阻塞读。因为它基于多版本，读到的可能不是最新数据，而是版本链里的某个历史版本。

快照读的前提是隔离级别不是 SERIALIZABLE；在 SERIALIZABLE 下，快照读会退化成当前读（变成加锁读）。

### 当前读

当前读读取记录的最新版本，并保证其他并发事务不能同时修改它，因此对读取的记录加锁。上面列出的 `FOR UPDATE`、`LOCK IN SHARE MODE` 以及所有写操作都是当前读。

一个常见困惑：**为什么事务里先快照读、别的事务提交后，再当前读能看到新值？** 因为两者机制完全不同——快照读用旧快照，当前读直接读最新加锁。下面的实测会清楚展示这一点。

## MVCC 和隔离级别

![隔离级别与并发问题](/imgs/mysql/mvcc/image-20241204213914469.png)

InnoDB 默认 REPEATABLE READ，靠 MVCC 解决脏读和不可重复读，配合临键锁解决幻读。单看 MVCC 的快照读机制：

![MVCC 在隔离级别中的位置](/imgs/mysql/mvcc/image-20241204214049794.png)

需要强调：MVCC 只在快照读时生效。幻读的完整解决是两条腿——**快照读靠 MVCC**（看到一致的旧快照，不出现新行），**当前读靠临键锁**（锁住范围，不让新行插进来）。单靠 MVCC 说"完全没有幻读"是不准确的。

## MVCC 实现原理

MVCC 依赖三样东西：记录的**隐式字段**、**Undo Log** 和 **Read View**。下面逐一拆解。

### 隐式字段

InnoDB 的每行记录除了自定义的列，还有几个隐式字段：

- `trx_id`（6 字节）：最近一次修改（INSERT/UPDATE）该记录的事务 ID。每次事务改动聚簇索引记录，都把自己的事务 ID 写进这里。
- `roll_pointer`（7 字节）：回滚指针，指向这条记录的上一个版本（存于 Undo Log），通过它能找到修改前的信息。
- `row_id`（6 字节）：隐藏主键。只有表没有主键时，InnoDB 才会用它生成聚簇索引。
- 删除标记（delete flag）：记录被删除时不是真的删掉，而是把这个标志位改掉（delete mark），为 MVCC 和后续回滚服务。

![行记录的隐式字段](/imgs/mysql/mvcc/image-20241204224622353.png)

### undo 日志

Undo Log 分两类：

- **insert undo log**：事务 INSERT 新记录时产生，只在回滚时需要，事务提交后可以直接丢弃。
- **update undo log**：UPDATE 或 DELETE 时产生，回滚和快照读都要用，不能随便删，只有在快照读和回滚都不再涉及它时，才由 **purge 线程**统一清理。

对 MVCC 真正有用的是 update undo log，它构成了版本链。看一个完整过程：

**第一步**，事务插入一条记录：name=Jerry，age=24，隐式主键=1，trx_id 和回滚指针假设为 NULL。

![插入初始记录](/imgs/mysql/mvcc/image-20241204224725973.png)

**第二步**，事务 1 把 name 改成 Tom：

1. 先给这行加排他锁；
2. 把该行数据拷贝到 Undo Log 作为旧记录；
3. 修改 name 为 Tom，把 trx_id 改成事务 1 的 ID，回滚指针指向刚拷贝的旧记录；
4. 事务提交，释放锁。

![事务1修改name](/imgs/mysql/mvcc/image-20241204225933965.png)

**第三步**，事务 2 把 age 改成 30：

1. 同样先加锁、把当前行拷贝到 Undo Log；
2. 因为已经有 Undo Log 了，新的旧记录作为链表头插到最前面；
3. 修改 age 为 30，trx_id 改成事务 2 的 ID，回滚指针指向刚拷贝的副本；
4. 提交释放锁。

![事务2修改age](/imgs/mysql/mvcc/image-20241204225912213.png)

这样，不同事务对同一记录的修改把 Undo Log 串成一条版本链：链首是最近的旧记录，链尾是最早的旧记录。注意：insert undo log 在事务提交后可能已被 purge 掉，图中保留只是为了演示完整链条。

### Read View（读视图）

#### 概念

版本链里有很多历史版本，一个事务到底该读哪个？这就是 Read View 要解决的问题——**可见性判断**。

Read View 是事务进行快照读那一刻生成的读视图，记录并维护当时系统里**活跃事务**（还没提交的事务）的 ID。每个事务开启时都会被分配一个 ID，递增分配，越晚的事务 ID 越大。

把版本链上某个版本的 `trx_id` 拿去和 Read View 比较，就能判断这个版本对当前事务是否可见；不可见就顺着 `roll_pointer` 找上一个版本继续判断。

#### 设计思路

- READ UNCOMMITTED：能读未提交改动，直接读最新版本，不需要 Read View。
- SERIALIZABLE：用加锁方式访问，不需要 Read View。
- READ COMMITTED 和 REPEATABLE READ：必须读到已提交事务的改动，核心问题就是判断版本链里哪个版本可见——这正是 Read View 的活。

Read View 有四个关键属性：

1. `creator_trx_id`：创建这个 Read View 的事务 ID。注意只有执行 INSERT/DELETE/UPDATE 时才会分配事务 ID，只读事务的事务 ID 默认为 0。
2. `trx_ids`：生成 Read View 时，系统里**活跃的读写事务 ID 列表**。
3. `up_limit_id`：活跃事务中最小的 ID（新版本源码里也叫 `min_trx_id`）。
4. `low_limit_id`：生成 Read View 时系统应分配给下一个事务的 ID（也叫 `max_trx_id`），即当前最大事务 ID + 1。

注意 `low_limit_id` **不是** `trx_ids` 里的最大值。例如当前有 ID 为 1、2、3 的事务，ID=3 的已提交，新读事务生成 Read View 时 `trx_ids`=[1,2]，`up_limit_id`=1，`low_limit_id`=4。

![Read View 的四个属性](/imgs/mysql/mvcc/image-20241204230331827.png)

#### ReadView 的规则

判断某个版本的 `trx_id` 是否可见，按下面的顺序：

1. 若 `trx_id == creator_trx_id`：这个版本是当前事务自己改的，可见。
2. 若 `trx_id < up_limit_id`：这个版本由 Read View 生成前就已提交的事务产生，可见。
3. 若 `trx_id >= low_limit_id`：这个版本由 Read View 生成后才开启的事务产生，不可见。
4. 若 `up_limit_id <= trx_id < low_limit_id`：再看 `trx_id` 是否在 `trx_ids` 里：
   - 在：说明生成 Read View 时该事务还活跃、未提交，它的改动不可见；
   - 不在：说明该事务在 Read View 生成前已提交，它的改动可见。

不符合可见性就顺着 `roll_pointer` 取版本链上更早的 `trx_id` 重复判断，直到找到可见版本。

![可见性判断源码片段](/imgs/mysql/mvcc/3133209-37bbaeadbb77f36c.png)

### 整体流程

把隐式字段、Undo Log、Read View 串起来，一次快照读的完整流程是：

1. 获取事务自己的版本号（事务 ID）；
2. 生成 Read View；
3. 读到记录后，把记录的 `trx_id` 与 Read View 比较；
4. 不符合可见性规则，就从 Undo Log 版本链取历史快照；
5. 返回符合规则的版本。

如果遍历到版本链最后一个版本仍不可见，这条记录对该事务就完全不可见，查询结果里不包含它。

来看一个模拟流程。假设事务 2 对某行做快照读，当前事务 1、3 活跃，事务 4 在事务 2 快照读前一刻刚提交。

![快照读生成 Read View](/imgs/mysql/mvcc/3133209-cbf70159f8628101.png)

Read View 记录活跃事务 1、3，`up_limit_id`=1，`low_limit_id`=5（4+1），`trx_ids`=[1,3]。

![Read View 的属性值](/imgs/mysql/mvcc/3133209-1d56c923cf5c6cad.png)

该行只被事务 4 改过，且事务 4 已提交。判断：trx_id=4，不小于 up_limit_id(1)，也不大于等于 low_limit_id(5)，且不在 [1,3] 里——满足可见性，所以事务 2 能读到事务 4 提交的最新版本。

![版本链判断过程](/imgs/mysql/mvcc/image-20241204232408499.png)

![判断结果](/imgs/mysql/mvcc/image-20241204235042951.png)

正因为 **Read View 生成时机**不同，才有了 RC 和 RR 下快照读结果的差别——这是本节实测的核心。

## MVCC 相关问题

### RR 如何在 RC 基础上解决不可重复读

区别只在一点：**首次快照读的时机**是否创建了 Read View，并一直复用。

![表1：事务B先快照读](/imgs/mysql/mvcc/3133209-1d04f4bede14f4b5.png)

![表2：事务B未提前快照读](/imgs/mysql/mvcc/3133209-ba10316e166babf6.png)

表 1 里事务 B 在事务 A 改金额**之前**做了一次快照读，创建了 Read View；此后事务 A 提交的新值对 B 不可见，B 后续快照读仍是旧值——所以"可重复读"。

表 2 里事务 B 在事务 A 改之前**没有**快照读，它的第一个快照读发生在事务 A 提交之后，这时的 Read View 已经能看到新值 400。也就是说，一个事务里"首次快照读"发生的位置，决定了它后续快照读的结果。

### RC 与 RR 下快照读有什么不同

- **RR 级别**：某个事务对某条记录的**第一次快照读**创建 Read View，之后所有快照读复用同一个 Read View。所以只要别的事务在你首次快照读之后提交，它的改动对你就一直不可见。
- **RC 级别**：事务里**每次快照读**都新生成一个 Read View，所以你能看到别的事务两次读之间提交的更新。

![RR：复用同一个 Read View](/imgs/mysql/mvcc/image-20241204215835907.png)

![RC：每次读生成新 Read View](/imgs/mysql/mvcc/image-20241204215830574.png)

一句话总结：**RC 每个 SELECT 一个新 Read View，RR 同一事务的第一个 SELECT 创建、之后复用**。

### 本机实测：RR 与 RC 的可见性差异

实验用 `t_account`，会话 A 读两次，中间让会话 B 把 money 从 1000 改成 500 并提交。

RR 级别（会话 A 两次快照读）：

<div class="run-result">
<p>运行结果</p>
<pre><code>A-1 first read   1000.00
   &lt;- 会话B在此提交 money=500
A-2 second read  1000.00    &lt;- 仍是旧值，可重复读</code></pre>
</div>

RC 级别（同样的时序）：

<div class="run-result">
<p>运行结果</p>
<pre><code>A-1 first read   1000.00
   &lt;- 会话B在此提交 money=500
A-2 second read   500.00    &lt;- 看到新提交的值</code></pre>
</div>

这组输出直观印证了 Read View 生成时机的差别。

### 本机实测：快照读 vs 当前读

同一个 RR 事务里，先普通 `SELECT`（快照读），B 提交后，再用 `FOR UPDATE`（当前读）：

<div class="run-result">
<p>运行结果</p>
<pre><code>A snapshot                    1000.00
   &lt;- 会话B提交 money=700
A current read FOR UPDATE     700.00    &lt;- 当前读看到最新值</code></pre>
</div>

同一个事务里两次读结果不同，不是异常——因为快照读和当前读是两套机制。写业务逻辑时如果混用，要清楚每一行读走的是哪条路径。

## 举例说明

原稿用 RC 和 RR 两个长例子推导 Read View 的可见性，这里保留其推演方式。假设 `student` 表只有一行，由事务 8 插入：

```sql
CREATE TABLE student (
  id INT, name VARCHAR(64), class VARCHAR(64), PRIMARY KEY (id)
) ENGINE=InnoDB;
INSERT INTO student VALUES (1, '张三', '一班');
```

![初始记录](/imgs/mysql/mvcc/image-20241204220514118.png)

### READ COMMITTED 隔离级别

每次读取前都生成新 Read View。事务 10、20 并发执行：

```sql
-- Transaction 10
BEGIN;
UPDATE student SET name='李四' WHERE id=1;
UPDATE student SET name='王五' WHERE id=1;
-- Transaction 20
BEGIN;
-- 更新一些别的表的记录
```

当事务 10 未提交时，另一个读事务看到的仍是 name=张三（旧版本）；事务 10 提交后，下一次快照读生成新 Read View，就能看到 name=王五。原稿用下面的图逐步展示了版本链与判断：

![RC 场景一](/imgs/mysql/mvcc/image-20241204220629393.png)

![RC 场景二](/imgs/mysql/mvcc/image-20241204221454788.png)

![RC 场景三](/imgs/mysql/mvcc/image-20241204221747472.png)

### REPEATABLE READ 隔离级别

只在第一次读取时生成 Read View，之后复用。同样的事务 10、20 时序，结果不同：

![RR 场景一](/imgs/mysql/mvcc/image-20241204222019921.png)

![RR 场景二](/imgs/mysql/mvcc/image-20241204222252019.png)

### 如何解决幻读

这是 MVCC 讨论里最容易说错的地方。看一个完整推演：假设 `student` 只有一行 id=1、trx_id=10，事务 A（trx_id=20）和事务 B（trx_id=30）并发。

**步骤 1**：事务 A 第一次查询 `SELECT * FROM student WHERE id >= 1`。生成 Read View：`trx_ids=[20,30]`，`up_limit_id=20`，`low_limit_id=31`，`creator_trx_id=20`。表中 id=1 的 trx_id=10，小于 up_limit_id，说明是 A 开启前已提交的，可见。结果：一行。

**步骤 2**：事务 B 插入 id=2、id=3 两行并提交。版本链更新。

![事务B插入新行](/imgs/mysql/mvcc/image-20241204222519671.png)

**步骤 3**：事务 A 第二次查询。RR 下不重新生成 Read View，仍用第一次的那个。id=2、3 的 trx_id=30，落在 up_limit_id(20) 和 low_limit_id(31) 之间，且 30 在 `trx_ids` 里——说明是和 A 同时启动、A 生成快照时还活跃的事务提交的，不可见。

![幻读判断结果](/imgs/mysql/mvcc/image-20241204222753682.png)

结论：**对快照读**，RR 下事务 A 两次看到的行一样，没有幻读。这是 MVCC 的功劳。

但要注意边界：如果事务 A 第二次用的是**当前读**（`FOR UPDATE`），它会读到最新数据，看到 id=2、3——这时防幻读靠的是临键锁把范围锁住，阻止 B 插入。所以完整表述是：**InnoDB 的 RR 隔离级别通过"MVCC（快照读）+ 临键锁（当前读）"共同解决幻读**，而不是单靠 MVCC。

## 本篇小结

- MVCC 靠隐式字段（trx_id/roll_pointer）、Undo Log 版本链、Read View 三件套实现，让快照读不加锁也能看到一致版本。
- 快照读是普通 SELECT，读历史版本；当前读是 `FOR UPDATE`/`LOCK IN SHARE MODE` 及所有写操作，读最新版本并加锁。
- 可见性判断看四个属性：`creator_trx_id`、`trx_ids`、`up_limit_id`、`low_limit_id`，不符合就沿版本链往前找。
- RC 每次快照读生成新 Read View；RR 首次快照读生成、之后复用。本机实测的 1000/500 与 1000/700 两组输出验证了这一点。
- 幻读的完整解决是"MVCC 快照读 + 临键锁当前读"，不是单靠 MVCC。
- MVCC 解决不了更新丢失，那要靠悲观锁或乐观锁——下一篇开始讲锁。
