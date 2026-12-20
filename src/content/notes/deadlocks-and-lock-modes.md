---
title: 锁（三）：死锁、悲观锁、乐观锁与隐式锁
section: 事务与锁
order: 35
description: 读懂死锁日志，比较悲观与乐观并发控制。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）的 InnoDB，与 **5.7.44** 的差异单独标注。本篇的死锁日志与隐式锁等待都在本机实测取得。

这是锁机制的最后一篇。前两篇讲了锁的分类和三种行锁算法，这一篇处理"锁出了问题怎么办"（死锁）和"应用层怎么控制并发"（悲观锁、乐观锁），最后补上隐式锁这个容易被忽略的细节。

## 死锁

### 死锁概念

死锁指两个事务都持有对方需要的锁，同时等待对方释放，而双方都不肯先释放自己的锁。

![死锁示意](/imgs/mysql/deadlocks-and-lock-modes/image-20220713220714098.png)

一个生活化的例子：用户 A 给用户 B 转账 100，同时用户 B 也给用户 A 转账 100。两个事务都要先锁住自己的账户、再去锁对方的账户，恰好同时锁住自己那一行后去申请对方的锁，就形成环。

![转账死锁](/imgs/mysql/deadlocks-and-lock-modes/image-20220713220936236.png)

### 产生死锁的必要条件

1. 两个或两个以上事务；
2. 每个事务都已持有锁，并且还在申请新锁；
3. 锁资源同时只能被一个事务持有，或不兼容；
4. 事务之间因持有和申请锁形成循环等待。

关键在于：**两个会话的加锁顺序不一致**。只要所有事务都按同一顺序加锁，就不会形成环。

### 常见死锁场景

**表锁死锁**：用户 A 访问表 A（锁住 A）后再访问表 B；用户 B 访问表 B（锁住 B）后再访问表 A。双方各等对方释放。这是程序逻辑 bug，解决办法只有一个——梳理逻辑，多表操作统一按相同顺序处理。

**行级锁死锁**：

- 场景一：事务执行了没有索引条件的查询，全表扫描把行锁升级为全表记录锁定，多个这样的事务并发就容易阻塞、死锁。解决：用 `EXPLAIN` 检查 SQL，给全表扫描的语句建合适索引。
- 场景二：两个事务分别想拿对方持有的锁，互相等待。解决：同一事务里一次性锁定所有需要的资源；按主键顺序处理数据，保证加锁顺序一致。

![行级锁死锁](/imgs/mysql/deadlocks-and-lock-modes/image-20230304141440409.png)

**共享锁转排他锁死锁**：事务 A 对某行加 S 锁后准备更新；事务 B 想更新这行，申请 X 锁被 A 的 S 锁挡住而等待；此时事务 A 也申请 X 锁升级，但 B 的 X 锁请求排在前面，A 被 B 阻塞——形成死锁。

```sql
-- 事务 A
SELECT * FROM dept WHERE deptno=1 LOCK IN SHARE MODE;  -- 加 S 锁
UPDATE dept SET dname='java' WHERE deptno=1;           -- 想升 X 锁（第 3 步）
-- 事务 B
UPDATE dept SET dname='Java' WHERE deptno=1;           -- 申请 X 锁，被 S 锁挡住（第 2 步）
```

解决思路：前端按钮点击后立即置灰，避免重复提交；或者用乐观锁控制，避免长事务持锁。

### 死锁排查

MySQL 提供了几个排查锁问题的入口。

**1. 看最近的死锁日志**

```sql
SHOW ENGINE INNODB STATUS\G
```

`LATEST DETECTED DEADLOCK` 段落记录最近一次死锁现场。本机 8.4.13 实测（两个事务交叉更新 t_student 的 id=1 和 id=3），日志片段：

<div class="run-result">
<p>运行结果</p>
<pre><code>LATEST DETECTED DEADLOCK
------------------------
2026-12-17 22:45:41 0x6c94
*** (1) TRANSACTION:
TRANSACTION 1876, ACTIVE 1 sec starting index read
LOCK WAIT 3 lock struct(s), heap size 1128, 2 row lock(s), undo log entries 1
UPDATE t_student SET extra='c' WHERE id=3

*** (1) HOLDS THE LOCK(S):
RECORD LOCKS space id 12 page no 4 index PRIMARY of table `mysql_lock_notes`.`t_student`
  trx id 1876 lock_mode X locks rec but not gap
Record lock, heap no 7 ... 0: len 4; hex 80000001; asc     ;;   &lt;- 持有 id=1 的 X 记录锁

*** (1) WAITING FOR THIS LOCK TO BE GRANTED:
RECORD LOCKS space id 12 page no 4 index PRIMARY of table `mysql_lock_notes`.`t_student`
  trx id 1876 lock_mode X locks rec but not gap waiting
Record lock, heap no 8 ... 0: len 4; hex 80000003; asc     ;;   &lt;- 等待 id=3 的 X 记录锁</code></pre>
</div>

读这类日志的方法是：先找每个事务的 `HOLDS THE LOCK(S)`（持有什么）和 `WAITING FOR THIS LOCK TO BE GRANTED`（在等什么），画出"谁等谁"，找到环；再看最后一行 `WE ROLL BACK TRANSACTION (n)`，知道 InnoDB 牺牲了谁。上面的片段里，事务 1876 持有 id=1、等待 id=3，另一半日志会是持有 id=3、等待 id=1——典型的环。

![死锁日志](/imgs/mysql/deadlocks-and-lock-modes/image-20230308225420789.png)

**2. 看行锁状态变量**

```sql
SHOW STATUS LIKE 'innodb_row_lock%';
```

![行锁状态变量](/imgs/mysql/deadlocks-and-lock-modes/image-20230308225719513.png)

其中较重要的是 `Innodb_row_lock_time_avg`（平均等待时长）、`Innodb_row_lock_waits`（等待总次数）、`Innodb_row_lock_time`（等待总时长）。等待次数高且平均等待长，说明系统里锁争用严重，要结合慢日志和死锁日志定位具体 SQL。

**3. 看事务与锁的明细（版本差异）**

- **5.7**：查 `information_schema.INNODB_TRX`、`INNODB_LOCKS`、`INNODB_LOCK_WAITS`。但 `INNODB_LOCKS` 只能看到阻塞别人的锁，未阻塞的锁看不到。
- **8.0+**：三张旧表移除，改用 `performance_schema.data_locks`、`data_lock_waits`，能看到事务**持有**和**等待**的所有锁。

本机 5.7.44 实测：两个事务争用 id=8 时，`INNODB_LOCKS` 里能看到两行 X RECORD 锁：

<div class="run-result">
<p>运行结果</p>
<pre><code>lock_id: 1852:35:3:4   lock_trx_id: 1852  lock_mode: X  lock_type: RECORD  lock_data: 8
lock_id: 1851:35:3:4   lock_trx_id: 1851  lock_mode: X  lock_type: RECORD  lock_data: 8</code></pre>
</div>

`INNODB_LOCK_WAITS`：

<div class="run-result">
<p>运行结果</p>
<pre><code>requesting_trx_id: 1852   blocking_trx_id: 1851</code></pre>
</div>

![INNODB_TRX 查询](/imgs/mysql/deadlocks-and-lock-modes/image-20241210233010060.png)

![data_locks 查询](/imgs/mysql/deadlocks-and-lock-modes/image-20241210233244904.png)

### 死锁处理

检测到死锁后，InnoDB 有两种处理方式：

**方式一：等待超时。** 参数 `innodb_lock_wait_timeout` 默认 **50 秒**（本机 8.4 与 5.7 都是 50）。超时后事务报错回滚。这种方式被动，等待期间业务会卡住。

![等待超时](/imgs/mysql/deadlocks-and-lock-modes/image-20220713221418100.png)

**方式二：死锁检测。** `innodb_deadlock_detect`（8.0 引入，本机 8.4.13 为 ON）开启后，InnoDB 用 **wait-for graph（等待图）** 主动检测：每次加锁请求进入等待时触发，根据"锁的信息链表"和"事务等待链表"画出等待图，一旦检测到环，就**回滚 undo 量最小的事务**，让其他事务继续。

![锁的信息链表与事务等待链表](/imgs/mysql/deadlocks-and-lock-modes/image-20220713221758941.png)

![wait-for graph](/imgs/mysql/deadlocks-and-lock-modes/image-20220713221830455.png)

死锁检测的代价：每个新被阻塞的线程都要判断是否因自己入图形成环，复杂度 O(n)。100 个并发线程同时更新同一行，要检测约 1 万次；1 万个线程就是上千万次，CPU 会被检测逻辑吃满。

应对思路：

- 高并发热点更新场景，可关闭死锁检测（`innodb_deadlock_detect=OFF`），靠超时兜底——但会可能出现大量超时，业务有损；
- 更推荐**控制并发量**：在中间件里把对同一行的更新排队，进入引擎前就串行化，引擎内部就不会有大量检测；
- 把逻辑上的一行拆成多行（如账户总额分散到多条记录，求和得到总数），从根上减少锁冲突。

### 如何避免死锁

归纳成几条可操作的做法：

- 统一访问顺序：多表、多行操作都按固定顺序（如按主键升序）加锁；
- 一次锁定所需全部资源，避免边执行边加锁；
- 走索引，避免全表扫描导致锁范围扩大；
- 控制事务大小，缩短持锁时间，及时提交；
- 大批量删除/更新加 `LIMIT`，减小加锁范围；
- 热点更新用乐观锁或排队机制，不要在数据库里高并发抢同一把锁。

![如何避免死锁](/imgs/mysql/deadlocks-and-lock-modes/image-20220714131008260.png)

## 悲观锁与乐观锁

这是应用层的两种并发控制思想：悲观锁假设冲突一定会发生，先加锁再操作；乐观锁假设冲突很少，操作时不加锁，提交时检测冲突。

### 悲观锁

悲观锁假设最坏情况，每次拿数据都上锁，别人想拿就阻塞直到锁释放。Java 里的 `synchronized`、`ReentrantLock` 就是这种思想。数据库里的行锁、表锁、读锁、写锁都是悲观锁的实现。

看秒杀扣库存的例子。商品 id=1001，quantity=100，不加锁的写法：

```sql
SELECT quantity FROM items WHERE id=1001;         -- 第1步：查库存
INSERT INTO orders(item_id) VALUES (1001);        -- 第2步：生成订单
UPDATE items SET quantity=quantity-num WHERE id=1001;  -- 第3步：减库存
```

两个线程同时读到 100，各自下单、各自减库存，就会超卖。改成悲观锁——查询时加 `FOR UPDATE`，并把整个流程放进同一个事务：

```sql
BEGIN;
SELECT quantity FROM items WHERE id=1001 FOR UPDATE;   -- 锁住这一行
INSERT INTO orders(item_id) VALUES (1001);
UPDATE items SET quantity=quantity-num WHERE id=1001;
COMMIT;
```

事务提交前，其他事务执行同样的 `FOR UPDATE` 会被阻塞，从而避免超卖。两个注意点：

- `FOR UPDATE` 之后，其他事务的**普通 SELECT**（快照读）不受影响，仍能读到数据；
- `FOR UPDATE` 执行中**所有扫描到的行都会被锁**，所以必须确保用了索引，否则会锁全表。

悲观锁的不足：依赖数据库锁机制，长事务下开销大，并发性能受影响。

### 乐观锁

乐观锁不是数据库提供的功能，要开发者自己实现：操作时不加锁，提交时检测冲突。它适合读多写少的场景，能提高吞吐量，也不会产生死锁。

**实现方式一：版本字段。** 表里加 `version` 列，读出数据时带上 version，更新时把读到的 version 作为条件：

```sql
UPDATE products SET quantity=quantity-1, version=version+1
WHERE id=1 AND version=#{version};
```

如果期间有别人改过，version 已变，这条 UPDATE 影响行数为 0，说明冲突，业务上重试或报错。本机 8.4.13 实测：

```text
SELECT quantity, version FROM t_version WHERE id=1;   -> 100, 1
UPDATE ... WHERE id=1 AND version=1;                  -> affected 1
UPDATE ... WHERE id=1 AND version=1;                  -> affected 0   <- 冲突被检测出来
SELECT quantity, version FROM t_version WHERE id=1;   -> 99, 2
```

![版本字段乐观锁](/imgs/mysql/deadlocks-and-lock-modes/image-20230304141037104.png)

**实现方式二：时间戳。** 加一个 timestamp 字段，更新时对比读到的时间戳与库里的时间戳是否一致，一致则提交，否则冲突。

乐观锁的适用场景与限制：

- 优点：读多写少时吞吐高，无死锁，不用数据库加锁开销；
- 缺点：它拦不住**程序之外**的数据库操作（比如直接连库改数据）；读写分离场景下，从库延迟会让更新一直失败，需要强制读主库；
- 高频修改同一行时，大量事务会因为冲突失败，可把条件从 `version` 换成业务条件（如 `quantity-1>0`），让每次修改都成功且不超卖。

![乐观锁下单流程](/imgs/mysql/deadlocks-and-lock-modes/image-20230308224213412.png)

**悲观锁 vs 乐观锁的选择**：写多、要求强一致、冲突频繁——用悲观锁；读多写少、冲突少见、希望高吞吐——用乐观锁。

![乐观锁与悲观锁对比](/imgs/mysql/deadlocks-and-lock-modes/image-20220713211417909.png)

## 隐式锁与显式锁

### 隐式锁

前面说 INSERT 通常不加锁。但如果一个事务刚插入一条记录（内存里还没生成锁结构），另一个事务立刻想给它加 S/X 锁或修改它，会不会读到脏数据？

InnoDB 用**事务 ID** 解决这个问题，形成一种"延迟加锁"的机制——隐式锁。

- **聚簇索引记录**：有 `trx_id` 隐藏列。当前事务插入记录后，`trx_id` 就是它自己的 ID。别的事务想给这条记录加 S/X 锁时，先看 `trx_id` 对应的事务是否还活跃：如果是，就**帮它**创建一个 X 锁结构（`is_waiting=false`），然后自己再创建一个锁结构进入等待。
- **二级索引记录**：没有 `trx_id`，但页面 Page Header 有 `PAGE_MAX_TRX_ID`，记录改动该页的最大事务 ID。如果它小于当前最小活跃事务 ID，说明改动都已提交；否则要回表找到对应聚簇索引记录，按上面的逻辑处理。

也就是说：新插入的记录虽然没显式加锁，但靠事务 ID 起到锁的作用。别的事务来加锁时，隐式锁才转成显式锁。这减少了正常情况下的加锁数量。

本机 8.4.13 实测：

```sql
-- 会话1
BEGIN;
INSERT INTO t_student VALUES (34,'周八','二班');
-- 会话2
BEGIN;
SELECT * FROM t_student LOCK IN SHARE MODE;   -- 被会话1阻塞
-- 观察
SELECT * FROM performance_schema.data_lock_waits\G
```

![会话1插入](/imgs/mysql/deadlocks-and-lock-modes/image-20241210232616494.png)

![会话2被阻塞](/imgs/mysql/deadlocks-and-lock-modes/image-20241210232643791.png)

![data_lock_waits](/imgs/mysql/deadlocks-and-lock-modes/image-20241210232701590.png)

隐式锁转换的流程可以概括为：

1. 每条记录有隐含 `trx_id`（聚簇索引 B+ 树里）；
2. 操作记录前先看 `trx_id` 对应的事务是否活跃，活跃就把隐式锁转成显式锁（为它加一把）；
3. 检查锁冲突，有冲突则创建锁并置为 waiting，无冲突跳到第 5 步；
4. 等待加锁成功、被唤醒或超时；
5. 写数据，把自己的 `trx_id` 写进去。

### 显式锁

通过特定语句主动加锁，就是显式锁：

```sql
SELECT ... LOCK IN SHARE MODE;  -- 显式共享锁
SELECT ... FOR UPDATE;          -- 显式排他锁
```

### 全局锁

顺带提一句全局锁：用 `FLUSH TABLES WITH READ LOCK` 让整个库只读，用于全库逻辑备份，用 `UNLOCK TABLES` 解锁。它对整个实例生效，会阻塞所有写操作，属于备份场景的特殊工具，日常不要随意使用。

## 本篇小结

- 死锁的四个必要条件里，最关键的是加锁顺序不一致；统一顺序、走索引、控制事务大小能避免绝大多数死锁。
- `SHOW ENGINE INNODB STATUS` 的 `LATEST DETECTED DEADLOCK` 要看 `HOLDS THE LOCK(S)` 和 `WAITING FOR THIS LOCK TO BE GRANTED`，画出等待环。
- 8.4 用 `innodb_deadlock_detect=ON` 主动检测并回滚 undo 最小的事务；`innodb_lock_wait_timeout=50` 是超时兜底。高并发热点更新要靠控制并发量或拆分热点行，而不是关检测。
- 悲观锁先加锁再操作、强一致但开销大；乐观锁提交时检测冲突、吞吐高但要自己实现，拦不住程序外的改库操作。
- 隐式锁靠 `trx_id` 延迟加锁，别的事务来加锁时才转成显式锁，减少加锁数量。
- 到此"事务与锁"五篇结束：事务建立概念框架，MVCC 讲快照读，三篇锁讲加锁与并发控制。下一组进入日志与恢复。
