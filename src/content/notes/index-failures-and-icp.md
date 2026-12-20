---
title: 索引失效与索引下推
section: 索引与查询优化
order: 25
description: 逐类复现索引不走的原因，并解释 ICP 如何减少回表。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）与 **MySQL 5.7.44** 的实测输出。所谓“索引失效”有两种完全不同的含义：一是索引结构上根本无法定位，二是优化器估算后认为不用索引更便宜。前者是规则问题，后者是成本问题，处理方式并不相同。

## 实验表

沿用第 23 篇的 `mysql_notes` 库：

```sql
CREATE TABLE t_emp (
  id INT PRIMARY KEY AUTO_INCREMENT,
  emp_no INT NOT NULL,
  name VARCHAR(20) NOT NULL,
  age INT NOT NULL,
  dept VARCHAR(20) NOT NULL,
  salary DECIMAL(10,2) NOT NULL,
  hire_date DATE NOT NULL,
  KEY idx_age (age),
  KEY idx_dept_age (dept, age),
  KEY idx_name_age (name, age)
) ENGINE=InnoDB;
```

为了让优化器按预期选择索引，部分例子用 `FORCE INDEX`。强制索引只用于观察结构差别，不应随便出现在业务 SQL 中：一旦数据分布变化，强制索引可能比优化器的选择更差。

## 结构上无法使用索引

### 前导列缺失

`idx_dept_age` 按 `dept` 再按 `age` 排序。跳过 `dept` 直接查 `age` 时，B+ 树中有序的是复合键，不是单独的 `age`。

```sql
EXPLAIN SELECT * FROM t_emp WHERE age = 28;
```

本机 8.4.13 的输出，因为表上恰好有单列索引 `idx_age`，优化器仍能走它：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key      key_len  ref    rows  filtered  Extra
1   SIMPLE       t_emp  NULL        ref   idx_age        idx_age  4        const  1     100.00    NULL</code></pre>
</div>

在一份去掉 `idx_age` 的副本上，同样查询退化成 `type=ALL`、`possible_keys=NULL`、`rows=8`、`Using where`。8.0+ 的首列基数很低时还可能触发跳跃扫描（见第 24 篇），但那是特例，不是常规用法。

### 对索引列做运算或函数

```sql
-- 通常无法使用 name 的有序性
EXPLAIN SELECT * FROM t_emp WHERE LEFT(name, 1) = 'A';

-- 把运算放到常量一侧
EXPLAIN SELECT * FROM t_emp WHERE name LIKE 'A%';
```

本机 8.4.13 上，前者 `name` 被 `LEFT` 包住，计划是全表扫描：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key   key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        ALL   NULL           NULL  NULL     NULL  8     100.00    Using where</code></pre>
</div>

把运算放到常量一侧后，`name LIKE 'A%'` 的前缀确定，计划走 `idx_name_age` 的范围扫描：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type   possible_keys  key           key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        range  idx_name_age   idx_name_age  82       NULL  1     100.00    Using index condition</code></pre>
</div>

B+ 树里存的是 `name` 的原值，不是 `LEFT(name, 1)` 的结果。8.0.13 起可以建立函数索引解决这类查询。下面另建一张两行的 `t_user`，后面的隐式类型转换也复用它：

```sql
CREATE TABLE t_user (
  id INT PRIMARY KEY,
  name VARCHAR(32) NOT NULL,
  phone VARCHAR(20) NOT NULL,
  KEY idx_lower_name ((LOWER(name))),
  KEY idx_phone (phone)
);

INSERT INTO t_user VALUES
  (1, 'Alice', '13800138000'),
  (2, 'Bob', '13900139000');

EXPLAIN SELECT * FROM t_user WHERE LOWER(name) = 'alice';
```

本机 8.4.13 输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table   partitions  type  possible_keys  key             key_len  ref    rows  filtered  Extra
1   SIMPLE       t_user  NULL        ref   idx_lower_name idx_lower_name  131      const  1     100.00    NULL</code></pre>
</div>

TREE 输出为 ``-> Index lookup on t_user using idx_lower_name (lower(`name`)='alice')``。

5.7 没有函数索引，只能改写 SQL 或额外维护生成列。

### 隐式类型转换

字符串列与数字比较时，MySQL 会把字符串列转换成数字：

```sql
-- phone 是 VARCHAR
EXPLAIN SELECT * FROM t_user WHERE phone = 13800138000;
```

本机 8.4.13 上 `possible_keys` 里有 `idx_phone`，但计划是全表扫描：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table   partitions  type  possible_keys  key   key_len  ref   rows  filtered  Extra
1   SIMPLE       t_user  NULL        ALL   idx_phone      NULL  NULL     NULL  2     50.00     Using where</code></pre>
</div>

这相当于 `CAST(phone AS number) = 13800138000`，列被包在转换里，索引无法定位。应让常量匹配列类型：

```sql
EXPLAIN SELECT * FROM t_user WHERE phone = '13800138000';
```

输出为：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table   partitions  type  possible_keys  key        key_len  ref    rows  filtered  Extra
1   SIMPLE       t_user  NULL        ref   idx_phone      idx_phone  82       const  1     100.00    NULL</code></pre>
</div>

同样的思路适用于日期：不要用 `DATE(create_time) = '2026-12-17'`，而应使用半开区间 `create_time >= '2026-12-17' AND create_time < '2026-12-18'`。

### 前导通配符

```sql
EXPLAIN SELECT * FROM t_emp WHERE name LIKE '%ice';
EXPLAIN SELECT * FROM t_emp WHERE name LIKE '%ice%';
```

B+ 树按字符串前缀有序，只有前缀确定才能定位起点。本机 8.4.13 上这两条 `EXPLAIN` 的输出相同，都是全表扫描：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key   key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        ALL   NULL           NULL  NULL     NULL  8     12.50     Using where</code></pre>
</div>

5.7.44 的结果相同。而确定前缀的 `LIKE 'A%'` 可以使用索引范围：

```sql
EXPLAIN SELECT * FROM t_emp WHERE name LIKE 'A%';
```

本机 8.4.13 输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type   possible_keys  key           key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        range  idx_name_age   idx_name_age  82       NULL  1     100.00    Using index condition</code></pre>
</div>

需要注意字符集与排序规则：8.4 默认 `utf8mb4_0900_ai_ci`，5.7 实验实例使用 `utf8mb4_general_ci`，比较行为可能不同。

## 优化器选择不用索引

### 小表与低选择性

实验表只有 8 行，同一条 SQL 在两个版本上就给出了不同计划：

```sql
SELECT * FROM t_emp WHERE dept = 'dev';
```

本机 8.4.13 走索引：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key           key_len  ref    rows  filtered  Extra
1   SIMPLE       t_emp  NULL        ref   idx_dept_age   idx_dept_age  82       const  4     100.00    NULL</code></pre>
</div>

5.7.44 直接全表扫描：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key   key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        ALL   idx_dept_age   NULL  NULL     NULL  8     50.00     Using where</code></pre>
</div>

8.4 的优化器认为走索引再回表更便宜，5.7 则选了整表扫描。数据量增长、分布变化后，计划还会改变；“小表一定不走索引”或“一定走索引”都不是规则。这也是不能只凭一张小表的 EXPLAIN 下结论的原因。

### OR 条件

```sql
SELECT * FROM t_emp WHERE age = 28 OR dept = 'dev';
```

8.4 对两侧分别使用 `idx_age` 与 `idx_dept_age`，做 index merge：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type         possible_keys         key                    key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        index_merge  idx_age,idx_dept_age  idx_age,idx_dept_age  4,82     NULL  5     100.00    Using sort_union(idx_age,idx_dept_age); Using where</code></pre>
</div>

5.7.44 相同 SQL 是全表扫描：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys         key   key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        ALL   idx_age,idx_dept_age  NULL  NULL     NULL  8     23.44     Using where</code></pre>
</div>

是否合并取决于代价估计，不是“OR 一定让索引失效”。

### 不等于与 NULL

```sql
EXPLAIN SELECT * FROM t_emp WHERE age <> 28;
EXPLAIN SELECT * FROM t_emp WHERE name IS NULL;
```

本机 8.4.13 上 `age <> 28` 仍走范围扫描：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type   possible_keys  key      key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        range  idx_age        idx_age  4        NULL  7     100.00    Using index condition</code></pre>
</div>

5.7.44 同一条退化成全表扫描：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key   key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        ALL   idx_age        NULL  NULL     NULL  8     87.50     Using where</code></pre>
</div>

`name` 定义为 NOT NULL，所以 `IS NULL` 在两个版本都直接返回 `Impossible WHERE`，不会执行扫描：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key   key_len  ref   rows  filtered  Extra
1   SIMPLE       NULL   NULL        NULL  NULL           NULL  NULL     NULL  NULL  NULL      Impossible WHERE</code></pre>
</div>

是否能用索引取决于数据分布、覆盖性与代价估计，不是由 `<>` 或 `IS NULL` 符号本身决定的。

### 统计信息过期

如果 `Cardinality` 偏差很大，优化器会选错索引。处理方式是更新统计信息：

```sql
ANALYZE TABLE t_emp;
```

8.4 还能对低选择性列建立直方图，给优化器更细的分布信息，详见第 27 篇。

## 索引下推 ICP

索引下推（Index Condition Pushdown，ICP）从 MySQL 5.6 开始提供。它把索引中已包含的列条件**下推到存储引擎**执行，从而减少回表次数。

没有 ICP 时，二级索引扫描的流程是：

```text
存储引擎根据索引区间读取索引项
  → 用主键回表读取完整行
  → Server 层再判断所有 WHERE 条件
```

有 ICP 时：

```text
存储引擎根据索引区间读取索引项
  → 在索引项上先判断能判断的 WHERE 条件
  → 只对仍可能满足条件的索引项回表
  → Server 层判断剩余条件
```

关键点是：**索引项里有的列，条件可以提前到存储引擎层判断**。回表依然可能存在，但次数减少。

### 实测开关

本机 8.4.13：

```sql
SET SESSION optimizer_switch='index_condition_pushdown=on';
EXPLAIN
SELECT * FROM t_emp FORCE INDEX(idx_name_age)
WHERE name LIKE 'A%' AND age = 24;
```

输出：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type  possible_keys  key           key_len  ref  rows  filtered  Extra
1   SIMPLE       t_emp  NULL        range  idx_name_age  idx_name_age  86       NULL 1     12.50     Using index condition</code></pre>
</div>

关闭开关后重新执行上面的 `EXPLAIN`：

```sql
SET SESSION optimizer_switch='index_condition_pushdown=off';
```

输出变为：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type   possible_keys  key           key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        range  idx_name_age   idx_name_age  86       NULL  1     12.50     Using where</code></pre>
</div>

5.7.44 在相同 SQL 上给出相同方向的差异。`index_condition_pushdown=on`：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type   possible_keys  key           key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        range  idx_name_age   idx_name_age  86       NULL  1     12.50     Using index condition</code></pre>
</div>

`index_condition_pushdown=off`：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table  partitions  type   possible_keys  key           key_len  ref   rows  filtered  Extra
1   SIMPLE       t_emp  NULL        range  idx_name_age   idx_name_age  86       NULL  1     12.50     Using where</code></pre>
</div>

`Using index condition` 是观察 ICP 是否生效的直接信号。

### 8.4 的 TREE 输出更直白

```sql
EXPLAIN FORMAT=TREE
SELECT * FROM t_emp FORCE INDEX(idx_name_age)
WHERE name LIKE 'A%' AND age = 24;
```

本机 8.4.13（范围上界里的 `?` 是排序规则补出的填充位）：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Index range scan on t_emp using idx_name_age over ('A' &lt;= name &lt;= 'A????????????????????????????????????????????????????????????????????????????' AND age = 24), with index condition: ((t_emp.age = 24) and (t_emp.`name` like 'A%'))  (cost=0.71 rows=1)</code></pre>
</div>

`with index condition` 后列出的是下推到索引层的条件。把 `TREE` 换成 `ANALYZE` 会再附上 `actual time`、`rows` 与 `loops`。TREE 与 ANALYZE 只在 8.x 可用，5.7 只能通过传统表格的 Extra 判断。

### ICP 的适用边界

- 主要用于二级索引，聚簇索引本身已经包含完整行；
- 适合范围、前缀匹配等索引扫描场景；
- 只能下推存储引擎能从索引项判断的条件；
- 覆盖索引通常不再需要回表，ICP 的收益会变小。

关闭 ICP 多用于诊断对比，不应作为常规调优手段。

## 排查顺序

遇到“索引失效”时按这个顺序问：

1. 索引列是否被函数、运算或类型转换包裹？
2. WHERE 是否跳过复合索引前导列？
3. LIKE 是否以 `%` 开头？
4. 优化器估计的行数是否严重偏离实际？
5. 是否真的需要 `SELECT *`，能否改成覆盖索引？
6. ICP 是否被关闭，Extra 是否出现 `Using index condition`？
7. 表是否太小，以至于全表扫描本来就更便宜？

下一篇把 EXPLAIN 的每个字段和四种输出格式系统讲清楚。
