---
title: 实战：派生表合并与一个 derived_merge 事故
section: 索引与查询优化
order: 30
description: 复现一个由派生表合并引发的错结果，并给出 8.4 与 5.7 的修复路径。
published: false
---

本文基于 **MySQL 8.4 LTS**（本机 8.4.13）与 **MySQL 5.7.44** 的实测输出。这是一个把优化器重写、SQL 标准和业务正确性放在一起看的案例：SQL 能跑出结果，不代表结果是对的。

## 问题：每组分数最高的是谁

实验表：

```sql
CREATE TABLE tb_score (
  id INT PRIMARY KEY,
  stu_name VARCHAR(20) NOT NULL,
  course_name VARCHAR(20) NOT NULL,
  score INT NOT NULL
) ENGINE=InnoDB;

INSERT INTO tb_score VALUES
(1,'张三','数学',90),
(2,'李四','语文',94),
(3,'张三','语文',98),
(4,'李四','数学',97),
(5,'李四','英语',99),
(6,'张三','英语',100);
```

要查“每科分数最高的学生姓名”。一种常见但错误的写法是：

```sql
SELECT stu_name, course_name, MAX(score)
FROM tb_score
GROUP BY course_name;
```

SQL 标准不允许 SELECT 中出现既没聚合、也没在 GROUP BY 里的 `stu_name`。MySQL 5.7.5 之后默认开启 `ONLY_FULL_GROUP_BY`，本机 8.4.13 与 5.7.44 都会直接报错：

<div class="run-result">
<p>运行结果</p>
<pre><code>ERROR 1055 (42000): Expression #1 of SELECT list is not in GROUP BY clause
and contains nonaggregated column 'mysql_notes.tb_score.stu_name' ...</code></pre>
</div>

原稿里的错结果来自关闭严格模式的旧环境。为了复现历史现场，先看放宽 `sql_mode` 后会怎样：

```sql
SET SESSION sql_mode='';
SELECT stu_name, course_name, MAX(score) FROM tb_score GROUP BY course_name;
```

本机 5.7.44：

<div class="run-result">
<p>运行结果</p>
<pre><code>stu_name  course_name  MAX(score)
张三      数学          97
李四      英语          100
李四      语文          98</code></pre>
</div>

数学最高分是 97，属于李四，但姓名显示张三。`MAX(score)` 取到了组内的最大值，`stu_name` 却来自组内的任意一行。这是不确定结果，不能作为业务逻辑依据。

## 派生表排序为什么没用

有人会想到先把数据按分数倒序，再分组：

```sql
SELECT t.stu_name, t.course_name, MAX(t.score)
FROM (
  SELECT stu_name, course_name, score
  FROM tb_score
  ORDER BY score DESC
) t
GROUP BY t.course_name;
```

在放宽 `sql_mode` 的本机 5.7.44 上结果仍是错的：

<div class="run-result">
<p>运行结果</p>
<pre><code>stu_name  course_name  MAX(t.score)
张三      数学          97
李四      英语          100
李四      语文          98</code></pre>
</div>

看计划：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table      type  possible_keys  key  rows  Extra
1   SIMPLE       tb_score   ALL   NULL           NULL 6     Using temporary; Using filesort</code></pre>
</div>

计划里没有 `<derived2>`，说明派生表没有物化，而是被合并到了外层查询。

## derived_merge 是什么

`derived_merge` 是 MySQL 5.7 引入的优化：把满足条件的派生表或视图引用合并进外层查询，省掉临时表与物化成本。

默认开启：

```sql
SELECT @@optimizer_switch;
-- derived_merge=on
```

合并后，下面两条 SQL 在语义上接近：

```sql
-- 有派生表
SELECT ... FROM (SELECT ... FROM tb_score ORDER BY score DESC) t GROUP BY ...;

-- 合并后近似等价于
SELECT ... FROM tb_score ORDER BY score DESC GROUP BY ...;
```

而 MySQL 文档明确指出：当外层使用聚合时，派生表里的 ORDER BY 会被忽略。因此“先排序再分组”没有产生预期效果。

关闭后重新执行：

```sql
SET SESSION optimizer_switch='derived_merge=off';
```

5.7.44 的计划出现物化派生表：

<div class="run-result">
<p>运行结果</p>
<pre><code>id  select_type  table       type  possible_keys  key  rows  Extra
1   PRIMARY      &lt;derived2&gt;  ALL   NULL           NULL 6     Using temporary; Using filesort
2   DERIVED      tb_score    ALL   NULL           NULL 6     Using filesort</code></pre>
</div>

结果变成：

<div class="run-result">
<p>运行结果</p>
<pre><code>stu_name  course_name  MAX(t.score)
李四      数学          97
张三      英语          100
张三      语文          98</code></pre>
</div>

在本次数据上，这恰好是正确姓名。但要注意：只有严格模式关闭时这类查询才返回结果；而且依赖“排序后取组第一行”仍不是可靠的标准 SQL 写法。

![派生表合并前后的执行计划](/imgs/mysql/derived-merge-case/20190812122417446.png)

## 8.4 上的表现

8.4.13 默认同样 `derived_merge=on`。关闭严格模式后，带派生表的查询返回：

<div class="run-result">
<p>运行结果</p>
<pre><code>stu_name  course_name  MAX(t.score)
张三      数学          97
李四      语文          98
李四      英语          100</code></pre>
</div>

TREE 计划：

<div class="run-result">
<p>运行结果</p>
<pre><code>-&gt; Table scan on &lt;temporary&gt;
    -&gt; Aggregate using temporary table
        -&gt; Table scan on tb_score</code></pre>
</div>

关闭 `derived_merge` 后，本机 8.4.13 得到：

<div class="run-result">
<p>运行结果</p>
<pre><code>stu_name  course_name  MAX(t.score)
张三      英语          100
张三      语文          98
李四      数学          97</code></pre>
</div>

8.4 的默认严格模式会在一开始就拒绝这条 SQL：

<div class="run-result">
<p>运行结果</p>
<pre><code>ERROR 1055 (42000): Expression #1 of SELECT list is not in GROUP BY clause ...</code></pre>
</div>

这其实是正确的保护：**不要让数据库猜组内该显示哪一行**。

![8.4 下的派生表与聚合](/imgs/mysql/derived-merge-case/20190812140207490.png)

## 正确的写法

### 8.4：窗口函数

MySQL 8.0 起支持窗口函数，按课程分区、按分数倒序编号即可：

```sql
SELECT stu_name, course_name, score
FROM (
  SELECT
    stu_name,
    course_name,
    score,
    ROW_NUMBER() OVER (
      PARTITION BY course_name
      ORDER BY score DESC
    ) AS rn
  FROM tb_score
) x
WHERE rn = 1
ORDER BY course_name;
```

本机 8.4.13：

<div class="run-result">
<p>运行结果</p>
<pre><code>stu_name  course_name  score
李四      数学          97
张三      英语          100
张三      语文          98</code></pre>
</div>

并列最高分时，`ROW_NUMBER()` 只取一行。如果要保留并列，用 `RANK()`；如果不跳号，用 `DENSE_RANK()`。

### 8.4 与 5.7 都能用：先求最高分再连接

```sql
SELECT s.stu_name, s.course_name, s.score
FROM tb_score s
JOIN (
  SELECT course_name, MAX(score) AS max_score
  FROM tb_score
  GROUP BY course_name
) m
  ON s.course_name = m.course_name AND s.score = m.max_score
ORDER BY s.course_name;
```

这个写法只依赖分组聚合的标准语义，不依赖派生表排序，也不依赖 `ONLY_FULL_GROUP_BY` 是否开启。并列最高分会全部返回。

### 5.7：没有窗口函数

5.7 不支持 `ROW_NUMBER()`，上面的连接写法是更稳妥的选择：

```sql
SELECT s.stu_name, s.course_name, s.score
FROM tb_score s
JOIN (
  SELECT course_name, MAX(score) AS max_score
  FROM tb_score
  GROUP BY course_name
) m ON s.course_name = m.course_name AND s.score = m.max_score;
```

可以用 `EXPLAIN` 确认派生表被物化还是合并，但查询结果不应依赖这一点。

## 什么时候关闭 derived_merge

关闭 `derived_merge` 可以让派生表先物化，在某些需要固定中间结果边界的场景下有用：

```sql
SET SESSION optimizer_switch='derived_merge=off';
```

但需要谨慎：

- 它影响当前会话内所有可合并的派生表与视图；
- 物化会引入临时表与额外 IO；
- 它只是改变执行方式，不能把不确定 SQL 变成正确 SQL；
- 全局关闭会影响所有新连接。

下面这些构造本身会阻止合并：聚合、`DISTINCT`、`GROUP BY`、`HAVING`、`LIMIT`、`UNION`、选择列表中的子查询、用户变量赋值、只引用字面值。这比依赖会话开关更局部。

## 事故复盘

这起“事故”的根因有三层：

1. SQL 依赖了非聚合列的任意值，结果本来就不确定；
2. 用派生表里的 ORDER BY 试图固定分组取行，但派生表合并让排序失效；
3. 关闭 `ONLY_FULL_GROUP_BY` 后，数据库不再阻止这种写法。

正确的处理顺序是：先改 SQL 到标准语义，再考虑优化器开关。不要反过来。

## 小结

- derived_merge 把派生表与外层查询合并，减少临时表成本；
- 合并后派生表里的 ORDER BY 在聚合场景下可能被忽略；
- 5.7 与 8.4 默认都可能发生合并；
- 8.4 的 `ONLY_FULL_GROUP_BY` 会在语法阶段拦住不确定的非聚合列；
- 求每组最大行，优先用 8.x 窗口函数或“先聚合再连接”，不要依赖排序和隐式取第一行。
