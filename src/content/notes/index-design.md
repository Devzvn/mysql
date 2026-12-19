---
title: 索引设计：选择性、最左前缀与覆盖索引
section: 索引与查询优化
order: 24
description: 把列顺序、选择性与覆盖扫描放进可执行的索引设计流程。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）的 InnoDB；与 5.7.44 的差异单独标注。借助上一篇的 B+ 树结构，这篇把“该建什么索引”从经验口诀变成一组可验证的判断。

## 设计从查询开始

索引不是表的装饰，而是为一组查询准备的有序副本。设计顺序应该是：

1. 找出高频、耗时、结果集大的 SQL；
2. 看 WHERE、JOIN、ORDER BY、GROUP BY、SELECT 分别用到哪些列；
3. 用复合索引尽量一次覆盖多个条件；
4. 用 EXPLAIN 和真实执行时间验证；
5. 上线后继续看使用率，删掉没有收益的索引。

MySQL 8.4 可以用 `sys.schema_unused_indexes` 辅助观察从未被使用的索引；但不能只看这个视图就删除，因为低频报表、季度任务也可能依赖它。

反过来，索引也不是越多越好。每多一个索引，INSERT、UPDATE、DELETE 都要多维护一棵 B+ 树，占用额外空间，优化器做选择时也要多比较一条路径。所以上面的第 5 步是删掉没有收益的索引，而不是把能想到的组合全建一遍。

## 选择性

选择性是列中不同值数量与总行数的比例：

```text
selectivity = COUNT(DISTINCT col) / COUNT(*)
```

越接近 1，越能通过索引过滤掉大量行。`SHOW INDEX` 的 `Cardinality` 是 InnoDB 对不同值数量的估计，可以直接作为选择性的近似来源。

本机 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>Table   Non_unique  Key_name       Seq_in_index  Column_name  Cardinality
t_emp   1           idx_dept_age   1             dept         3
t_emp   1           idx_dept_age   2             age          8
t_emp   1           idx_name_age   1             name         8</code></pre>
</div>

`dept` 只有 3 个不同值，`name` 有 8 个不同值，因此把 `name` 放在复合索引左侧更利于等值过滤。

选择性低不等于完全不能建索引。如果低选择性列与高选择性列组合，或者用于覆盖扫描、排序、分组，仍然可能有价值。但单独给“性别”“是否删除”这类列建索引通常收益很低。

唯一索引常被误当成“更好的选择性”，其实两者是两回事。唯一索引保证索引列或列组合不重复，等值命中后最多只有一行，优化器查到一个值就可以停；但它不会让低选择性列变得更有区分度，写入时每次还要多做一次唯一性检查。区分度只看不同值的比例，和索引是否唯一无关。

### 前缀索引

长字符串列直接建索引会让每个索引项很大。一个 16 KB 的页能放下的索引项越多，同样的数据量树越矮，扫描区间时读的页也越少。除了截断前缀，能用更短的列类型（比如在范围内用 `INT` 而不是长 `VARCHAR`）也属于同一个思路。可以只索引前 N 个字符：

```sql
CREATE TABLE t_prefix (
  id INT PRIMARY KEY,
  email VARCHAR(64) NOT NULL,
  KEY idx_email_8 (email(8))
);
```

查询仍能写出完整条件，索引先按前 8 个字符定位候选行，再由计划里的 `Filter` 比较完整值：

```sql
SELECT id, email FROM t_prefix WHERE email = 'alice@example.com';
```

本机 8.4.13 的 TREE 输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Filter: (t_prefix.email = 'alice@example.com')  (cost=1.1 rows=1)
    -&gt; Index lookup on t_prefix using idx_email_8 (email='alice@example.com')  (cost=1.1 rows=1)</code></pre>
</div>

前缀长度的选择要兼顾过滤效果与空间。可以比较不同前缀长度的区分度：

```sql
SELECT
  COUNT(DISTINCT LEFT(email, 4)) / COUNT(*) AS p4,
  COUNT(DISTINCT LEFT(email, 8)) / COUNT(*) AS p8,
  COUNT(DISTINCT LEFT(email, 16)) / COUNT(*) AS p16
FROM t_prefix;
```

需要注意：前缀索引不能用于完整值的排序与分组，也不能作为覆盖索引提供完整列值。

## 最左前缀原则

复合索引 `(a, b, c)` 的 B+ 树先按 a 排序，a 相同再按 b，b 相同再按 c。因此它可以服务：

```sql
WHERE a = ?
WHERE a = ? AND b = ?
WHERE a = ? AND b = ? AND c = ?
WHERE a = ? ORDER BY b, c
WHERE a = ? AND b = ? ORDER BY c
```

通常不能高效服务：

```sql
WHERE b = ?
WHERE c = ?
WHERE b = ? AND c = ?
```

这就是最左前缀原则。它不是“优化器不够聪明”，而是有序结构本身决定的：跳过第一列后，后面的键在全局上并不有序。

优先找最左列，但也不是绝对。MySQL 8.0.13 起支持索引跳跃扫描（skip scan）：当第一列不同值很少、查询条件只涉及后面的列时，优化器可以按第一列的每个取值分别做区间查找，计划里出现 `Using index for skip scan`。它依赖首列基数很低，`skip_scan` 开关默认打开；5.7 没有这个能力。所以“跳过第一列一定不能用索引”在 8.4 上不成立，但也不要把它当成常规设计手段。

另一个常见口诀是“(a, b, c) 相当于建了 a、ab、abc 三个索引”。准确地说，它只是能服务这三种最左前缀，并不是三个独立索引：单独查 b 或 c 仍没有有序入口；a 用范围条件后，b、c 不能再用于定位区间；写入和空间开销也只有一份，而不是三份。

本机 8.4.13 上，`idx_dept_age (dept, age)` 可以服务：

```sql
SELECT name, age FROM t_emp WHERE dept = 'dev' ORDER BY age;
```

不过示例表只有 8 行，优化器认为全表扫描再排序更便宜，默认计划的 TREE 输出是 `-> Sort: t_emp.age` 加 `Table scan on t_emp`。用 `FORCE INDEX` 固定走这条索引，才能看清索引顺序免排序的结构：

```sql
EXPLAIN FORMAT=TREE SELECT name, age
FROM t_emp FORCE INDEX (idx_dept_age)
WHERE dept = 'dev' ORDER BY age;
```

输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Index lookup on t_emp using idx_dept_age (dept='dev')  (cost=0.7 rows=2)</code></pre>
</div>

计划中没有单独的排序阶段，因为索引已经给出 `age` 的顺序。`FORCE INDEX` 只用于教学演示，线上不要靠它固定计划；数据量上来后，优化器自己也会选这个索引。

![最左前缀与复合索引](/imgs/mysql/index-design/image-20230304122659542.png)

### 列顺序怎么排

常用的经验顺序是：

1. 等值条件列在前；
2. 范围条件列在后；
3. 排序列放在能利用索引顺序的位置；
4. 高选择性列通常更靠前，但要服从查询模式。

例如：

```sql
SELECT * FROM orders
WHERE user_id = ? AND status = ? AND created_at BETWEEN ? AND ?
ORDER BY created_at;
```

常考虑 `(user_id, status, created_at)`：前两列等值定位，第三列范围扫描，也兼顾排序。

但经验顺序必须被实测验证。优化器可能因为统计信息、回表成本、LIMIT 或 ICP 选择别的索引，不能只靠口诀。

## 覆盖索引

当 SELECT 需要的所有列都在索引里时，InnoDB 不必回表，Extra 显示 `Using index`。最常见的做法就是把 WHERE 和 SELECT 用到的列放进同一个复合索引。

![什么是覆盖索引：只从索引树读取所需列，不必再查表](/imgs/mysql/index-design/image-20230304122609154.png)

本机实验：

```sql
SELECT name, age FROM t_emp WHERE name = 'Alice';
```

`idx_name_age (name, age)` 覆盖这两个输出列：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key           key_len  ref    rows  filtered  Extra
1   SIMPLE       t_emp  NULL        ref   idx_name_age   idx_name_age  82       const  1     100.00    Using index</code></pre>
</div>

而下面这条要读 `salary`，必须回表：

```sql
SELECT salary FROM t_emp WHERE name = 'Alice';
```

这条的 Extra 实际输出是 `NULL`，而不会是 `Using index`。如果 WHERE 里还有索引后续列上的条件，可能出现 `Using index condition`（下一篇讲 ICP），但那也不是覆盖索引。

![覆盖索引避免回表](/imgs/mysql/index-design/image-20230304122621070.png)

覆盖索引的价值不只是少一次回表。对于聚合查询，如果索引列能完整回答查询，扫描二级索引通常比扫描更宽的主键树更便宜：

```sql
SELECT dept, COUNT(*) FROM t_emp GROUP BY dept;
```

本机 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Group aggregate: count(0)  (cost=1.85 rows=2.83)
    -&gt; Covering index scan on t_emp using idx_dept_age  (cost=1.05 rows=8)</code></pre>
</div>

`Covering index scan` 直接说明这次分组读的是覆盖索引。

## 函数索引、降序索引与不可见索引

### 函数索引

在 5.7 中，把列包在函数里通常无法使用普通索引：

```sql
SELECT * FROM t_func WHERE LOWER(name) = 'alice';
```

8.0.13 起可以建立函数索引：

```sql
CREATE INDEX idx_lower ON t_func ((LOWER(name)));
```

本机 8.4.13 实测：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Index lookup on t_func using idx_lower (lower(`name`)='alice')  (cost=2.2 rows=2)</code></pre>
</div>

函数索引在内部实现为隐藏生成列上的索引。表达式必须是确定性的，查询里的写法也要和索引定义一致，否则优化器匹配不上。它解决的是表达式查询，不解决所有隐式转换问题；写反数据类型仍可能导致索引失效，下一篇展开。

### 降序索引

5.7 虽然接受 `DESC` 语法，但会忽略它；`SHOW CREATE TABLE` 里只剩普通复合索引。8.0 起，InnoDB 真正支持降序索引：

```sql
CREATE INDEX idx_a_b ON t_desc (a ASC, b DESC);

SELECT a, b FROM t_desc ORDER BY a ASC, b DESC;
```

本机 8.4.13 直接走覆盖索引扫描，没有 filesort：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Covering index scan on t_desc using idx_a_b  (cost=1.1 rows=1)</code></pre>
</div>

单列倒序其实不需要降序索引，普通索引反向扫描即可，计划里会显示 `(reverse)`：

```sql
EXPLAIN FORMAT=TREE SELECT a FROM t_desc ORDER BY a DESC;
```

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Covering index scan on t_desc using idx_a_b (reverse)  (cost=1.1 rows=1)</code></pre>
</div>

降序索引真正省事的是多列方向不一致的排序，比如 `ORDER BY a ASC, b DESC`。5.7 会忽略列定义里的 `DESC`，遇到这种混合排序只能 filesort。

### 不可见索引

8.0.23 起，索引可以设为不可见：

```sql
ALTER TABLE t_user ALTER INDEX idx_name INVISIBLE;
ALTER TABLE t_user ALTER INDEX idx_name VISIBLE;
```

不可见索引仍参与写入维护，但优化器不会使用它。适合在删除前观察一段时间：如果业务指标没有恶化，再真正删除。排查计划时也可以只在当前会话让优化器看见它：

```sql
SET SESSION optimizer_switch = 'use_invisible_indexes=on';
```

5.7 没有不可见索引、函数索引和真正的降序索引；这是升级后索引设计空间明显变化的地方。

## 一个可用的设计清单

拿到一条慢 SQL 后按顺序问：

1. WHERE 哪些列是等值，哪些是范围？
2. JOIN 键在两个表上都有合适索引吗？
3. ORDER BY / GROUP BY 能否由同一个复合索引满足？
4. SELECT 能否被索引覆盖，避免大结果集回表？
5. 字符串列是否长到需要前缀索引？
6. 是否存在函数、隐式转换或前导通配符？
7. 统计信息是否更新，索引是否真的被使用？

用 EXPLAIN 验证，再用真实数据量压测。下一篇把这些“不能好好走索引”的情况集中复现。
