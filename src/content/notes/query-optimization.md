---
title: 查询优化：连接、子查询、排序、分组与分页
section: 索引与查询优化
order: 28
description: 把连接顺序、半连接、文件排序与深分页放进同一套优化框架。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）的 InnoDB 优化器；5.7.44 在连接算法、CTE 与窗口函数上的差异单独标注。前几篇解决“索引怎么建”，这一篇处理“SQL 怎么写”。

## 连接查询

### 驱动表与被驱动表

嵌套循环连接的逻辑是：

```text
for row in 驱动表:
    for row in 被驱动表 where 连接条件匹配:
        输出
```

所以被驱动表的连接列上应该有索引，否则外层每读一行都要扫一次内层表。

实验表：

```sql
t_emp(id PK, name, age, dept, ..., KEY idx_dept_age(dept, age))
t_dept(dept PK, leader, budget)
```

一条最简单的连接：

```sql
SELECT e.name, d.leader
FROM t_emp e JOIN t_dept d ON e.dept = d.dept;
```

8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Nested loop inner join  (cost=2.85 rows=8)
    -&gt; Table scan on d  (cost=0.55 rows=3)
    -&gt; Index lookup on e using idx_dept_age (dept=d.dept)  (cost=0.589 rows=2.67)</code></pre>
</div>

优化器让较小的 `d` 做驱动表，再对 `e` 做索引查找。这就是“小表驱动大表”在计划里的样子。

![关联查询优化](/imgs/mysql/query-optimization/image-20241201135326334.png)

### 8.4 的哈希连接

没有合适索引时，8.4 可以使用哈希连接：

```sql
DROP TABLE IF EXISTS t_join_a, t_join_b;
CREATE TABLE t_join_a AS SELECT emp_no, dept, salary FROM t_emp;
CREATE TABLE t_join_b AS SELECT dept, leader FROM t_dept;

EXPLAIN FORMAT=TREE
SELECT a.emp_no, b.leader
FROM t_join_a a JOIN t_join_b b ON a.dept = b.dept;
```

8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Inner hash join (a.dept = b.dept)  (cost=3.2 rows=3)
    -&gt; Table scan on a  (cost=0.117 rows=8)
    -&gt; Hash
        -&gt; Table scan on b  (cost=0.55 rows=3)</code></pre>
</div>

哈希连接从 MySQL 8.0.18 引入，适合等值连接且没有合适索引的场景。它需要为哈希表分配内存，内存不足时会分块落盘。

5.7.44 对同样 SQL 给出：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key  key_len  ref  rows  filtered  Extra
1   SIMPLE       b        NULL        ALL   NULL           NULL  NULL     NULL 3     100.00    NULL
1   SIMPLE       a        NULL        ALL   NULL           NULL  NULL     NULL 8     12.50     Using where; Using join buffer (Block Nested Loop)</code></pre>
</div>

5.7 只能用 Block Nested Loop，通过 join buffer 减少内层扫描次数，但成本仍高于正确的索引连接或哈希连接。

### LEFT JOIN 的索引位置

```sql
SELECT e.name, d.leader
FROM t_emp e LEFT JOIN t_dept d ON e.dept = d.dept;
```

LEFT JOIN 保留左表所有行，右表连接键 `t_dept.dept` 是主键，天然适合查找。反过来写成右表驱动时，要保证左表的 `dept` 有索引。

优化器有时会把 LEFT JOIN 简化成 INNER JOIN：当 WHERE 对右表列施加了非空过滤，左表未匹配的行本来就会被丢弃。这不是错误，而是语义等价改写。

### STRAIGHT_JOIN

```sql
SELECT e.name, d.leader
FROM t_emp e STRAIGHT_JOIN t_dept d ON e.dept = d.dept;
```

它强制按书写顺序连接。只有在确认优化器选错驱动表时才使用；数据量变化后应重新验证。

## 子查询

`IN` 子查询通常被改写成半连接（semijoin）：

```sql
SELECT e.name
FROM t_emp e
WHERE e.dept IN (SELECT dept FROM t_dept WHERE budget > 250000);
```

本机 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Nested loop inner join
    -&gt; Filter: (t_dept.budget &gt; 250000.00)
        -&gt; Table scan on t_dept
    -&gt; Index lookup on e using idx_dept_age (dept=t_dept.dept)</code></pre>
</div>

`EXISTS` 写法在优化器内部可以得到相同计划：

```sql
SELECT e.name
FROM t_emp e
WHERE EXISTS (
  SELECT 1 FROM t_dept d
  WHERE d.dept = e.dept AND d.budget > 250000
);
```

两个查询的 TREE 输出在本机完全一致。这说明“IN 一定比 EXISTS 慢”不是可靠结论；要不要用索引、能否半连接、是否需要物化，才是关键。

相关子查询若无法改写为半连接，会对外层每行执行一次，需特别关注 EXPLAIN 中的依赖条件与执行次数。

## ORDER BY 优化

排序有两条路径：

1. 利用索引顺序，计划中不出现额外 filesort；
2. 读取后排序，Extra 出现 `Using filesort`。

能利用索引的例子：

```sql
SELECT name, age FROM t_emp WHERE dept='dev' ORDER BY age;
```

`idx_dept_age (dept, age)` 先按 dept 定位，再按 age 有序返回，8.4.13 的计划是：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Index lookup on t_emp using idx_dept_age (dept='dev')</code></pre>
</div>

不能利用索引的例子：

```sql
SELECT * FROM t_emp ORDER BY salary;
```

没有 salary 索引，必须 filesort。

![Order By 使用索引](/imgs/mysql/query-optimization/image-20230311112222597.png)

### filesort 不等于落盘

`Using filesort` 表示优化器无法完全靠索引满足排序。它可能在内存中完成，也可能因结果太大使用临时文件。8.4 可以通过 `EXPLAIN ANALYZE` 的 actual time 与 `SHOW STATUS LIKE 'Sort%'` 观察排序行为。

### 混合升降序

5.7 忽略索引里的 `DESC`，混合 `ORDER BY a ASC, b DESC` 通常需要额外排序。8.0 起支持真正的降序索引：

```sql
CREATE INDEX idx_a_b ON t_desc (a ASC, b DESC);
SELECT a, b FROM t_desc ORDER BY a ASC, b DESC;
```

本机 8.4.13 直接走覆盖索引扫描，无 filesort。

## GROUP BY 优化

分组同样有两种路径：

- 索引有序分组：按索引顺序读，边读边聚合；
- 临时表分组：Extra 出现 `Using temporary`。

本机：

```sql
SELECT dept, COUNT(*) FROM t_emp GROUP BY dept;
```

输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Group aggregate: count(0)
    -&gt; Covering index scan on t_emp using idx_dept_age</code></pre>
</div>

`idx_dept_age` 的第一列是 dept，且查询只用到 dept 与计数，因此可以覆盖扫描。

如果分组列上没有索引，优化器会用临时表。8.4 对 GROUP BY 不再默认隐式排序，不能依赖“GROUP BY 顺带排好序”；需要排序时显式写 ORDER BY。

![Group By 优化](/imgs/mysql/query-optimization/image-20230311105748807.png)

## 分页优化

深分页：

```sql
SELECT * FROM t_emp ORDER BY id LIMIT 10000, 5;
```

本机 8.4.13 的计划：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Limit/Offset: 5/10000 row(s)
    -&gt; Index scan on t_emp using PRIMARY</code></pre>
</div>

MySQL 必须先扫描并丢弃前 10000 行。改进方式是用上一页的最大主键做游标：

```sql
SELECT * FROM t_emp WHERE id > 10000 ORDER BY id LIMIT 5;
```

这样直接从主键树定位，不再跳过前面的行。缺点是只能“下一页”式遍历，不能任意跳页。

另一种做法是延迟连接：

```sql
SELECT e.*
FROM t_emp e
JOIN (
  SELECT id FROM t_emp ORDER BY id LIMIT 10000, 5
) x ON x.id = e.id;
```

先在窄索引上分页，再回表取完整行，减少回表次数。

![分页查询优化](/imgs/mysql/query-optimization/image-20230305195533150.png)

## 其他常用改写

### COUNT

```sql
COUNT(*)   -- 统计行数，InnoDB 通常需要扫描
COUNT(id)  -- 统计非 NULL 的 id
COUNT(1)   -- 统计每行常量 1
```

在 InnoDB 中 `COUNT(*)` 没有 MyISAM 那样的常量时间优化。通常会选择最小的可用索引做扫描。

### EXISTS 与 IN

前文已说明：优先看计划，不背口诀。相关子查询无法半连接时，改写为 JOIN 或半连接更稳定。

### LIMIT 1

```sql
SELECT 1 FROM t_emp WHERE age = 28 LIMIT 1;
```

存在即返回，适用于只判断有无的场景。仍能受益于 `idx_age`。

### INSERT

批量插入减少往返：

```sql
INSERT INTO t (a,b) VALUES (1,2),(3,4),(5,6);
```

大批量导入可考虑按主键顺序插入，减少页分裂与二级索引维护的随机性。

## 小结

- 连接优化的核心是驱动表顺序与被驱动表连接键索引；
- 8.4 有哈希连接，5.7 只有嵌套循环与 Block Nested Loop；
- IN 与 EXISTS 的快慢取决于能否改写为半连接；
- 排序与分组优先利用索引顺序；
- 深分页用游标条件替代大 OFFSET；
- 所有改写都应用 EXPLAIN 与真实数据量验证。
